import express, { type ErrorRequestHandler, type Response } from "express";
import { requireApiKey } from "./auth.js";
import { checkText, ModelError, ModelUnavailableError, UnusableReplyError } from "./checker.js";
import { checkDb, pool } from "./db.js";
import type { ApiKey } from "./keys.js";
import { MAX_BODY_SIZE, validateCheckRequest } from "./limits.js";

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

// Saves a failed request to OpenRouter so it counts toward the daily limit. Never throws: a failed insert is only logged,
// so the model call can carry on (retry or fail) as if nothing happened.
async function recordFailedCheck(text: string, rules: string[], apiKeyId: string): Promise<void> {
  try {
    await pool.query("INSERT INTO checks (text, rules, status, api_key_id) VALUES ($1, $2, 'failed', $3)", [
      text,
      JSON.stringify(rules),
      apiKeyId,
    ]);
  } catch (insertErr) {
    console.error("Failed to record failed check:", insertErr);
  }
}

// Read on every request so the limit can be changed without a restart (and in tests).
function dailyCheckLimit(): number {
  const limit = Number(process.env.DAILY_CHECK_LIMIT);
  return process.env.DAILY_CHECK_LIMIT?.trim() && Number.isFinite(limit) && limit >= 0 ? limit : 50;
}

// The total limit covers all keys together; the key limit covers one person.
type ReachedLimit = { error: "daily_limit_reached" | "key_daily_limit_reached"; limit: number };

// Thrown when a daily limit is reached before a retry; the error handler answers it like the normal limit.
class DailyLimitReachedError extends Error {
  override name = "DailyLimitReachedError";
  constructor(readonly reached: ReachedLimit) {
    super(`Daily check limit of ${reached.limit} reached (${reached.error})`);
  }
}

const TODAY = "checks.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'";

// Number of checks made today (UTC), failed ones included. A failing query rejects and becomes a 500.
async function checksToday(): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM checks WHERE ${TODAY}`);
  return rows[0]!.count;
}

// The same for one person: counted by name across all their keys, so rotating a key doesn't reset it.
async function checksTodayFor(name: string): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM checks JOIN api_keys ON api_keys.id = checks.api_key_id
     WHERE api_keys.name = $1 AND ${TODAY}`,
    [name],
  );
  return rows[0]!.count;
}

// The limit that stops another model call, or null. If both are reached, the total one is reported.
async function reachedLimit(apiKey: ApiKey): Promise<ReachedLimit | null> {
  const total = dailyCheckLimit();
  if ((await checksToday()) >= total) return { error: "daily_limit_reached", limit: total };
  if ((await checksTodayFor(apiKey.name)) >= apiKey.dailyLimit) {
    return { error: "key_daily_limit_reached", limit: apiKey.dailyLimit };
  }
  return null;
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
  // so a failed model call or a failed insert never reaches res.json.
  const { text, rules } = validation.value;

  // Daily limits: checked before the model is called. A failing count query rejects and becomes a 500.
  const reached = await reachedLimit(apiKey);
  if (reached) {
    sendDailyLimitReached(res, reached);
    return;
  }

  // Runs after every failed request to OpenRouter, so a retry is counted and quarantined like the first try.
  const outcome = await checkText(text, rules, {
    onFailedAttempt: async (err) => {
      // Only replies the model actually sent go to quarantine; timeouts and network errors have nothing to keep.
      if (err instanceof UnusableReplyError) await quarantine(text, rules, err);
      // Every request we sent uses up one check from the daily limit, so a failed one gets a row too.
      await recordFailedCheck(text, rules, apiKey.id);
    },
    // A retry is another request against the limits, and the failed try above already used one, so check again.
    beforeRetry: async () => {
      const reached = await reachedLimit(apiKey);
      if (reached) throw new DailyLimitReachedError(reached);
    },
  });
  const { result, reasons, model } = outcome;
  // JSON.stringify because pg would otherwise send JS arrays as Postgres arrays, not JSONB.
  await pool.query(
    "INSERT INTO checks (text, rules, result, reasons, model, api_key_id) VALUES ($1, $2, $3, $4, $5, $6)",
    [text, JSON.stringify(rules), result, JSON.stringify(reasons), model, apiKey.id],
  );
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
