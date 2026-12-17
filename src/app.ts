import express, { type ErrorRequestHandler, type Response } from "express";
import { requireApiKey } from "./auth.js";
import { checkText, ModelError, ModelUnavailableError, UnusableReplyError } from "./checker.js";
import { checkDb, pool } from "./db.js";
import type { ApiKey } from "./keys.js";
import { MAX_BODY_SIZE, validateCheckRequest } from "./limits.js";
import { reserveCheck, type ReachedLimit } from "./reservations.js";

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

// 429 with Retry-After pointing at the next UTC midnight, when the counts start again.
function sendDailyLimitReached(res: Response, { error, limit }: ReachedLimit): void {
  const now = new Date();
  const resetsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  res
    .status(429)
    .set("Retry-After", String(Math.ceil((resetsAt.getTime() - now.getTime()) / 1000)))
    .json({ error, limit, resetsAt: resetsAt.toISOString() });
}

app.post("/check", requireApiKey, parseJson, async (req, res) => {
  const apiKey: ApiKey = res.locals.apiKey;
  // Validation runs before any limit: a rejected request never writes to the database, counts or calls the model.
  const validation = validateCheckRequest(req.body);
  if (!validation.ok) {
    const { status, error, message } = validation.error;
    res.status(status).json({ error, message });
    return;
  }
  // Express 5 forwards a rejected promise to the error handler below,
  // so a failed model call or a failed database write never reaches res.json.
  const { text, rules } = validation.value;

  // Daily limits: a pending row is saved before the model is called. A failing reservation becomes a 500.
  const reservation = await reserveCheck(apiKey, text, rules);
  if (!reservation.ok) {
    sendDailyLimitReached(res, reservation.reached);
    return;
  }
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
  const { result, reasons, model } = outcome;
  // A failing update rejects and becomes a 500; the row stays pending and still counts.
  await pool.query("UPDATE checks SET status = 'ok', result = $2, reasons = $3, model = $4 WHERE id = $1", [
    checkId,
    result,
    JSON.stringify(reasons),
    model,
  ]);
  res.json({ result, reasons });
});

app.get("/health",async (req, res) => {
  try {
    await checkDb();
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false })
  }
});

app.use((req, res) => {
  res.status(404).json({ error: "This route doesnt exist" });
  return;
})

// Catch-all error handler: always answer with JSON instead of Express's HTML stack-trace page.
// Registered after the routes so it sees errors from all of them.
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err instanceof DailyLimitReachedError) {
    sendDailyLimitReached(res, err.reached);
    return;
  }
  // Checked before ModelError because ModelUnavailableError is a subclass of it.
  if (err instanceof ModelUnavailableError) {
    console.error("Model unavailable:", err.message);
    res.status(503).json({
      error: "model_unavailable",
      message: "The model isn't responding right now. Please try again in a few minutes.",
    });
    return;
  }
  if (err instanceof ModelError) {
    console.error("Model call failed:", err.message);
    res.status(502).json({ error: "The checking model failed or returned an unusable reply" });
    return;
  }
  // Errors from express.json(): a body over the size limit, or one that isn't valid JSON.
  if (err?.type === "entity.too.large") {
    res.status(413).json({ error: "input_too_large", message: `body must be at most ${MAX_BODY_SIZE}` });
    return;
  }
  if (err?.type === "entity.parse.failed") {
    res.status(400).json({ error: "invalid_input", message: "body must be a valid JSON object" });
    return;
  }
  // Other express.json() errors (e.g. an unsupported charset) carry a 4xx status and a safe message.
  const status = typeof err?.status === "number" && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error("Unhandled error:", err);
  res.status(status).json({ error: status === 500 ? "Internal server error" : err.message });
};
app.use(errorHandler);

// Vercel runs the default export of this file.
export default app;
