import { fileURLToPath } from "node:url";
import express, { type ErrorRequestHandler, type RequestHandler, type Response } from "express";
import { requireApiKey } from "./auth.js";
import { checkText, ModelError, ModelUnavailableError, UnusableReplyError } from "./checker.js";
import { checkDb, pool } from "./db.js";
import { loadWebsiteKey, type ApiKey } from "./keys.js";
import { MAX_BODY_SIZE, validateCheckRequest } from "./limits.js";
import { checksLeft, nextResetAt, reserveCheck, type ReachedLimit } from "./reservations.js";

export const app = express();
// Used on the route, after the API key check, so nothing is parsed for a caller without a key.
// A body over the limit or with broken JSON never reaches the route handler; the error handler turns it into JSON.
const parseJson = express.json({ limit: MAX_BODY_SIZE });

// A response to send: both routes build one, and /web/check adds the checks left before sending it.
type Answer = { status: number; headers?: Record<string, string>; body: Record<string, unknown> };

function send(res: Response, { status, headers, body }: Answer): void {
  if (headers) res.set(headers);
  res.status(status).json(body);
}

// Saves an unusable model reply for later inspection. Never throws: a failed insert is only logged,
// so the model call can carry on (retry or fail) as if nothing happened.
async function quarantine(text: string, rules: string[], err: UnusableReplyError): Promise<void> {
  try {
    await pool.query(
      "INSERT INTO quarantine (text, rules, raw_reply, reason) VALUES ($1, $2, $3, $4)",
      [text, JSON.stringify(rules), err.rawReply, err.reason],
    );
  } catch (insertErr) {
    console.error("Failed to save unusable reply to quarantine:", insertErr);
  }
}

// Marks a reserved check as failed. Never throws: if the update fails it is only logged and the row stays
// pending, which still counts toward the limits, so the model call can carry on (retry or fail).
async function markFailed(checkId: string): Promise<void> {
  try {
    await pool.query("UPDATE checks SET status = 'failed' WHERE id = $1", [checkId]);
  } catch (updateErr) {
    console.error("Failed to record failed check:", updateErr);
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

// The whole check behind both POST routes: validate, reserve, call the model, save the result.
// Validation runs before any limit: a rejected request never writes to the database, counts or calls the model.
// Model and database errors reject; Express 5 passes them to the error handler.
async function runCheck(apiKey: ApiKey, requestBody: unknown): Promise<Answer> {
  const validation = validateCheckRequest(requestBody);
  if (!validation.ok) {
    const { status, error, message } = validation.error;
    return { status, body: { error, message } };
  }
  const { text, rules } = validation.value;

  // Daily limits: a pending row is saved before the model is called. A failing reservation becomes a 500.
  const reservation = await reserveCheck(apiKey, text, rules);
  if (!reservation.ok) return dailyLimitReached(reservation.reached);
  // The row for the model call in progress; a retry gets its own.
  let checkId = reservation.checkId;

  // Runs after every failed request to OpenRouter, so a retry is counted and quarantined like the first try.
  const outcome = await checkText(text, rules, {
    onFailedAttempt: async (err) => {
      // Only replies the model actually sent go to quarantine; timeouts and network errors have nothing to keep.
      if (err instanceof UnusableReplyError) await quarantine(text, rules, err);
      await markFailed(checkId);
    },
    // A retry is another request against the limits, so it needs its own reservation.
    beforeRetry: async () => {
      const retry = await reserveCheck(apiKey, text, rules);
      if (!retry.ok) throw new DailyLimitReachedError(retry.reached);
      checkId = retry.checkId;
    },
  });
  const { result, reasons, broken, model } = outcome;
  // A failing update rejects and becomes a 500; the row stays pending and still counts.
  await pool.query(
    "UPDATE checks SET status = 'ok', result = $2, reasons = $3, broken = $4, model = $5 WHERE id = $1",
    [checkId, result, JSON.stringify(reasons), JSON.stringify(broken), model],
  );
  return { status: 200, body: { result, reasons, broken } };
}

app.post("/check", requireApiKey, parseJson, async (req, res) => {
  send(res, await runCheck(res.locals.apiKey, req.body));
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
      console.error("Failed to count the checks left:", err);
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

// Every error of POST /web/check (bad JSON, model, database, missing website row) gets the same JSON as
// elsewhere, plus the checks left.
const webErrorHandler: ErrorRequestHandler = async (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  await sendWeb(res, errorResponse(err));
};

const webCheck: RequestHandler = async (req, res) => {
  await sendWeb(res, await runCheck(res.locals.apiKey, req.body));
};
// webErrorHandler is part of this route, so it runs before the catch-all error handler.
app.post("/web/check", useWebsiteKey, parseJson, webCheck, webErrorHandler);

// What the web page shows on load. Never calls the model and writes nothing.
app.get("/web/status", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const website = await websiteKey();
  res.json({ checksLeft: await checksLeft(website), limit: website.dailyLimit, resetsAt: nextResetAt().toISOString() });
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
  if (status === 500) console.error("Unhandled error:", err);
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
