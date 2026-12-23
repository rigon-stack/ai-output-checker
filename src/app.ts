import { fileURLToPath } from "node:url";
import { waitUntil } from "@vercel/functions";
import express, { type ErrorRequestHandler, type RequestHandler, type Response } from "express";
import { requireApiKey } from "./auth.js";
import { checkText, ModelError, ModelUnavailableError, UnusableReplyError } from "./checker.js";
import { checkDb, pool } from "./db.js";
import { loadWebsiteKey, type ApiKey } from "./keys.js";
import { send, ownUnavailable, tooManyChecks, tooManyOpen, type Answer } from "./answers.js";
import { cleanup, cronAllowed } from "./cleanup.js";
import { sendFeedback } from "./feedback.js";
import { serverStatus } from "./gate.js";
import { MAX_BODY_SIZE, readFlag, validateCheckRequest, type CheckInput } from "./limits.js";
import { describeError, describeUnexpected } from "./log.js";
import { emptySlots, runForApi } from "./own-checks.js";
import { checksLeft, nextResetAt, reserveCheck, type ReachedLimit } from "./reservations.js";
import { feedbackVisitorOf, personOf, takeStart, visitorOf } from "./speed.js";
import { explainWebCheck, leaveWebCheck, readWebCheck, startWebCheck } from "./web-checks.js";

export const app = express();
// Used on the route, after the API key check, so nothing is parsed for a caller without a key.
// A body over the limit or with broken JSON never reaches the route handler; the error handler turns it into JSON.
const parseJson = express.json({ limit: MAX_BODY_SIZE });

// Saves an unusable model reply for later inspection. Never throws: a failed insert is only logged,
// so the model call can carry on (retry or fail) as if nothing happened.
async function quarantine(text: string, rules: string[], err: UnusableReplyError): Promise<void> {
  try {
    await pool.query(
      "INSERT INTO quarantine (text, rules, raw_reply, reason) VALUES ($1, $2, $3, $4)",
      [text, JSON.stringify(rules), err.rawReply, err.reason],
    );
  } catch (insertErr) {
    console.error("Failed to save unusable reply to quarantine:", describeError(insertErr));
  }
}

// Marks a reserved check as failed. Never throws: if the update fails it is only logged and the row stays
// pending, which still counts toward the limits, so the model call can carry on (retry or fail).
async function markFailed(checkId: string): Promise<void> {
  try {
    await pool.query("UPDATE checks SET status = 'failed' WHERE id = $1", [checkId]);
  } catch (updateErr) {
    console.error("Failed to record failed check:", describeError(updateErr));
  }
}

// Thrown when a daily limit is reached before a retry; the error handler answers it like the normal limit.
class DailyLimitReachedError extends Error {
  override name = "DailyLimitReachedError";
  constructor(readonly reached: ReachedLimit) {
    super(`Daily check limit of ${reached.limit} reached (${reached.error})`);
  }
}

// Thrown when the website's row in api_keys is missing, so the web routes never run a check without a limit.
class WebsiteKeyMissingError extends Error {
  override name = "WebsiteKeyMissingError";
  constructor() {
    super('The "website" row in api_keys is missing or revoked. Run the migrations (006 creates it).');
  }
}

// 429 with Retry-After pointing at the next UTC midnight, when the counts start again.
function dailyLimitReached({ error, limit }: ReachedLimit): Answer {
  const now = new Date();
  const resetsAt = nextResetAt(now);
  return {
    status: 429,
    headers: { "Retry-After": String(Math.ceil((resetsAt.getTime() - now.getTime()) / 1000)) },
    body: { error, limit, resetsAt: resetsAt.toISOString() },
  };
}

// The whole check behind POST /web/check: validate, then the OpenRouter check.
// Validation runs before any limit: a rejected request never writes to the database, counts or calls the model.
// Model and database errors reject; Express 5 passes them to the error handler.
async function runCheck(apiKey: ApiKey, requestBody: unknown): Promise<Answer> {
  const validation = validateCheckRequest(requestBody);
  if (!validation.ok) return invalidInput(validation.error);
  return runOpenRouter(apiKey, { ...validation.value, saveText: true });
}

function invalidInput({ status, error, message }: { status: number; error: string; message: string }): Answer {
  return { status, body: { error, message } };
}

// The check on OpenRouter, with the daily limits: reserve, call the model, save the result. The input is validated.
// Without saveText the row never gets the text, the words or the reasons; the caller still does.
async function runOpenRouter(apiKey: ApiKey, input: CheckInput): Promise<Answer> {
  const { text, rules, saveText } = input;
  // Daily limits: a pending row is saved before the model is called. A failing reservation becomes a 500.
  const reservation = await reserveCheck(apiKey, input);
  if (!reservation.ok) return dailyLimitReached(reservation.reached);
  // The row for the model call in progress; a retry gets its own.
  let checkId = reservation.checkId;

  // Runs after every failed request to OpenRouter, so a retry is counted and quarantined like the first try.
  const outcome = await checkText(text, rules, {
    onFailedAttempt: async (err) => {
      // Only replies the model actually sent go to quarantine; timeouts and network errors have nothing to keep.
      // Without saveText not even those: a reply can quote the text. The log says why it was unusable.
      if (err instanceof UnusableReplyError) {
        if (saveText) await quarantine(text, rules, err);
        else console.warn(`Unusable reply for check ${checkId}, not kept because its text isn't saved: ${err.reason}`);
      }
      await markFailed(checkId);
    },
    // A retry is another request against the limits, so it needs its own reservation.
    beforeRetry: async () => {
      const retry = await reserveCheck(apiKey, input);
      if (!retry.ok) throw new DailyLimitReachedError(retry.reached);
      checkId = retry.checkId;
    },
  });
  const { result, reasons, broken, model } = outcome;
  // A failing update rejects and becomes a 500; the row stays pending and still counts.
  await pool.query(
    "UPDATE checks SET status = 'ok', result = $2, reasons = $3, broken = $4, model = $5 WHERE id = $1",
    [
      checkId,
      result,
      JSON.stringify(saveText ? reasons : []),
      JSON.stringify(saveText ? broken : emptySlots(broken.map((entry) => entry.rule))),
      model,
    ],
  );
  return { status: 200, body: { result, reasons, broken, model } };
}

// POST /check: our own server, or an error. An API caller sees no message before sending, so OpenRouter is used only
// with allow_backup: true. Order: validate, speed limit, our own server, then the backup.
async function apiCheck(apiKey: ApiKey, requestBody: unknown, signal: AbortSignal): Promise<Answer> {
  const validation = validateCheckRequest(requestBody);
  if (!validation.ok) return invalidInput(validation.error);
  const allowBackup = readFlag(requestBody, "allow_backup", false);
  if (!allowBackup.ok) return invalidInput(allowBackup.error);
  const saveText = readFlag(requestBody, "save_text", true);
  if (!saveText.ok) return invalidInput(saveText.error);
  const input: CheckInput = { ...validation.value, saveText: saveText.value };

  // Per person (the key's name), so rotating a key or having several doesn't give more.
  const person = personOf(apiKey.name);
  const speed = await takeStart(person);
  if (!speed.ok) return tooManyChecks(speed.retryAfterSeconds);

  const own = await runForApi(apiKey.id, input, person, signal);
  if (own.kind === "answer") {
    const { result, reasons, broken, model } = own;
    return {
      status: 200,
      // reasons holds only the reasons that exist; a rule whose reason couldn't be made has reason and words null.
      body: { result, reasons, broken, provider: "own", model },
    };
  }
  // Nobody is listening any more; whatever is sent goes nowhere.
  if (own.kind === "gone") return { status: 499, body: { error: "client_closed" } };
  // Their own open checks are in the way, not our server: no backup for that.
  if (own.kind === "too_many_open") return tooManyOpen();
  // The gate has dropped the check by now, so it never runs twice.
  if (allowBackup.value) {
    const backup = await runOpenRouter(apiKey, input);
    return backup.status === 200 ? { ...backup, body: { ...backup.body, provider: "openrouter" } } : backup;
  }
  if (own.kind === "busy") return ownUnavailable("busy", own.waitSeconds);
  if (own.kind === "down") return ownUnavailable("server_down");
  return ownUnavailable(own.error);
}

app.post("/check", requireApiKey, parseJson, async (req, res) => {
  // The caller closing the connection before the answer stops the wait and drops the check on our server.
  const left = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) left.abort();
  });
  const answer = await apiCheck(res.locals.apiKey, req.body, left.signal);
  if (!left.signal.aborted) send(res, answer);
});

// The web page's routes need no key: they use the website's row, whose limit all visitors share.
// A missing row is an error, never a reason to check without a limit.
async function websiteKey(): Promise<ApiKey> {
  const website = await loadWebsiteKey();
  if (!website) throw new WebsiteKeyMissingError();
  return website;
}

const useWebsiteKey: RequestHandler = async (req, res, next) => {
  res.locals.apiKey = await websiteKey();
  next();
};

// Sends an answer of POST /web/check with the checks left today, counted after the check so failed calls
// and retries are included. On a 429, limit is still the website's; error says which limit stopped it.
// If the count fails, checksLeft is null and the answer goes out unchanged.
async function sendWeb(res: Response, answer: Answer): Promise<void> {
  const website: ApiKey | undefined = res.locals.apiKey;
  let left: number | null = null;
  if (website) {
    try {
      left = await checksLeft(website);
    } catch (err) {
      console.error("Failed to count the checks left:", describeError(err));
    }
  }
  send(res, {
    ...answer,
    body: {
      ...answer.body,
      checksLeft: left,
      limit: website?.dailyLimit ?? null,
      resetsAt: nextResetAt().toISOString(),
    },
  });
}

// Every error of the web routes (bad JSON, model, database, missing website row) gets the same JSON as elsewhere,
// plus the checks left.
const webErrorHandler: ErrorRequestHandler = async (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  await sendWeb(res, errorResponse(err));
};

// The OpenRouter answer of /web/check keeps its old shape until the new page replaces this route.
const webCheck: RequestHandler = async (req, res) => {
  const answer = await runCheck(res.locals.apiKey, req.body);
  if (answer.status === 200) delete answer.body.model;
  await sendWeb(res, answer);
};
// webErrorHandler is part of this route, so it runs before the catch-all error handler.
app.post("/web/check", useWebsiteKey, parseJson, webCheck, webErrorHandler);

// The routes of the new page: start, read, explain again and leave a check. Every answer, errors included, says
// which provider it is about and is never cached.
async function sendWebChecks(res: Response, answer: Answer): Promise<void> {
  res.set("Cache-Control", "no-store");
  await sendWeb(res, { ...answer, body: { ...answer.body, provider: res.locals.provider ?? null } });
}

const webChecksErrorHandler: ErrorRequestHandler = async (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  await sendWebChecks(res, errorResponse(err));
};

// The provider is set before anything can fail, so the error answers carry it too.
const ownProvider: RequestHandler = (req, res, next) => {
  res.locals.provider = "own";
  next();
};

const startCheck: RequestHandler = async (req, res) => {
  const requested = (req.body as Record<string, unknown> | undefined)?.provider;
  res.locals.provider = requested === undefined || requested === "own" ? "own" : requested === "openrouter" ? "openrouter" : null;
  // The backup runs exactly like POST /web/check, with the website's daily limit.
  const answer = await startWebCheck(res.locals.apiKey, req.body, visitorOf(req), (input) =>
    runOpenRouter(res.locals.apiKey, input),
  );
  await sendWebChecks(res, answer);
};
// For one check, by its id: read it, explain it again, leave it.
const forCheck =
  (run: (id: string) => Promise<Answer>): RequestHandler =>
  async (req, res) => {
    await sendWebChecks(res, await run(String(req.params.id)));
  };

app.post("/web/checks", useWebsiteKey, parseJson, startCheck, webChecksErrorHandler);
app.get("/web/checks/:id", ownProvider, useWebsiteKey, forCheck(readWebCheck), webChecksErrorHandler);
app.post("/web/checks/:id/explain", ownProvider, useWebsiteKey, forCheck(explainWebCheck), webChecksErrorHandler);
app.delete("/web/checks/:id", ownProvider, useWebsiteKey, forCheck(leaveWebCheck), webChecksErrorHandler);

// What the web page shows on load. Never calls a model and writes nothing. server is our own server: up, busy or
// down; asking it can't make this route fail.
app.get("/web/status", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const website = await websiteKey();
  const [left, server] = await Promise.all([checksLeft(website), serverStatus()]);
  res.json({
    checksLeft: left,
    limit: website.dailyLimit,
    resetsAt: nextResetAt().toISOString(),
    server: server.kind,
    waitSeconds: server.kind === "down" ? null : server.waitSeconds,
  });
});

const noStore: RequestHandler = (req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
};

// Feedback from the web page. The notice to us goes out after the answer, so the visitor never waits for it; waitUntil
// keeps the function on Vercel alive until it is done.
app.post("/web/feedback", noStore, parseJson, async (req, res) => {
  const { answer, notify } = await sendFeedback(req.body, feedbackVisitorOf(req));
  send(res, answer);
  if (notify) waitUntil(notify());
});

// Once a day, called by Vercel (crons in vercel.json). Nothing happens without the right secret.
app.get("/cron/cleanup", noStore, async (req, res) => {
  if (!cronAllowed(req.headers.authorization)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  send(res, await cleanup());
});

app.get("/health",async (req, res) => {
  try {
    await checkDb();
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false })
  }
});

// The web page (public/). Vercel serves that folder from its CDN and never reaches this; it is here so the page
// also works with `npm run dev`. It comes after every API route, so it can't change any of them.
app.use(express.static(fileURLToPath(new URL("../public/", import.meta.url)), { index: "index.html" }));

app.use((req, res) => {
  res.status(404).json({ error: "This route doesnt exist" });
  return;
})

// Turns any error into a JSON answer instead of Express's HTML stack-trace page.
function errorResponse(err: any): Answer {
  if (err instanceof DailyLimitReachedError) return dailyLimitReached(err.reached);
  // Checked before ModelError because ModelUnavailableError is a subclass of it.
  if (err instanceof ModelUnavailableError) {
    console.error("Model unavailable:", err.message);
    return {
      status: 503,
      body: { error: "model_unavailable", message: "The model isn't responding right now. Please try again in a few minutes." },
    };
  }
  if (err instanceof ModelError) {
    console.error("Model call failed:", err.message);
    return { status: 502, body: { error: "The checking model failed or returned an unusable reply" } };
  }
  if (err instanceof WebsiteKeyMissingError) {
    console.error(err.message);
    return { status: 500, body: { error: "Internal server error" } };
  }
  // Errors from express.json(): a body over the size limit, or one that isn't valid JSON.
  if (err?.type === "entity.too.large") {
    return { status: 413, body: { error: "input_too_large", message: `body must be at most ${MAX_BODY_SIZE}` } };
  }
  if (err?.type === "entity.parse.failed") {
    return { status: 400, body: { error: "invalid_input", message: "body must be a valid JSON object" } };
  }
  // Other express.json() errors (e.g. an unsupported charset) carry a 4xx status and a safe message.
  const status = typeof err?.status === "number" && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error("Unhandled error:", describeUnexpected(err));
  return { status, body: { error: status === 500 ? "Internal server error" : err.message } };
}

// Catch-all error handler, registered after the routes so it sees errors from all of them.
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  send(res, errorResponse(err));
};
app.use(errorHandler);

// Vercel runs the default export of this file.
export default app;
