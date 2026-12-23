import type pg from "pg";
import { pool } from "./db.js";
import type { ApiKey } from "./keys.js";
import type { CheckInput } from "./limits.js";

// The total limit covers all keys together; the key limit covers one person.
export type ReachedLimit = { error: "daily_limit_reached" | "key_daily_limit_reached"; limit: number };

export type Reservation = { ok: true; checkId: string } | { ok: false; reached: ReachedLimit };

// Any fixed number, as long as every app instance uses the same one.
const LIMIT_LOCK_ID = 727_001;

// Only OpenRouter checks count toward the daily limits: they are the backup that costs money and is limited.
// Checks on our own server have their own line and the speed limit; counting them would use up the backup.
const TODAY =
  "checks.provider = 'openrouter' AND checks.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'";

// Read on every request so the limit can be changed without a restart (and in tests).
export function dailyCheckLimit(): number {
  const limit = Number(process.env.DAILY_CHECK_LIMIT);
  return process.env.DAILY_CHECK_LIMIT?.trim() && Number.isFinite(limit) && limit >= 0 ? limit : 50;
}

// The next UTC midnight, when both counts start again.
export function nextResetAt(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

// OpenRouter checks made today (UTC), whatever their status: by everyone, and by this key's name. The person's count
// goes by name across all their keys, so rotating a key doesn't reset it.
async function countToday(db: pg.Pool | pg.PoolClient, apiKey: ApiKey): Promise<{ all: number; own: number }> {
  const all = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM checks WHERE ${TODAY}`);
  const own = await db.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM checks JOIN api_keys ON api_keys.id = checks.api_key_id
     WHERE api_keys.name = $1 AND ${TODAY}`,
    [apiKey.name],
  );
  return { all: all.rows[0]!.count, own: own.rows[0]!.count };
}

// The limit that stops another model call, or null. If both are reached, the total one is reported.
async function reachedLimit(client: pg.PoolClient, apiKey: ApiKey): Promise<ReachedLimit | null> {
  const total = dailyCheckLimit();
  const { all, own } = await countToday(client, apiKey);
  if (all >= total) return { error: "daily_limit_reached", limit: total };
  if (own >= apiKey.dailyLimit) return { error: "key_daily_limit_reached", limit: apiKey.dailyLimit };
  return null;
}

// How many more checks this key can make today: the smaller of what is left of its own limit and of the
// total limit, never below 0. Counted like reserveCheck, but without the lock, so it can be a moment out of date.
export async function checksLeft(apiKey: ApiKey): Promise<number> {
  const { all, own } = await countToday(pool, apiKey);
  return Math.max(0, Math.min(apiKey.dailyLimit - own, dailyCheckLimit() - all));
}

// Takes one check from both limits by saving a pending row, or says which limit is reached.
// Call it before every model call. The advisory lock lives in Postgres, so it makes count-then-insert
// one step across all app instances. It is released at commit, before the model is called.
export async function reserveCheck(apiKey: ApiKey, { text, rules, saveText }: CheckInput): Promise<Reservation> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    // READ COMMITTED, so the counts see rows committed while this transaction waited for the lock.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query("SELECT pg_advisory_xact_lock($1)", [LIMIT_LOCK_ID]);
    const reached = await reachedLimit(client, apiKey);
    if (reached) {
      await client.query("ROLLBACK");
      return { ok: false, reached };
    }
    const { rows } = await client.query<{ id: string }>(
      "INSERT INTO checks (text, text_saved, rules, status, api_key_id) VALUES ($1, $2, $3, 'pending', $4) RETURNING id",
      // JSON.stringify because pg would otherwise send JS arrays as Postgres arrays, not JSONB.
      [saveText ? text : null, saveText, JSON.stringify(rules), apiKey.id],
    );
    await client.query("COMMIT");
    return { ok: true, checkId: rows[0]!.id };
  } catch (err) {
    // A connection that can't roll back is thrown away rather than returned to the pool with the lock.
    await client.query("ROLLBACK").catch((rollbackErr: Error) => (broken = rollbackErr));
    throw err;
  } finally {
    client.release(broken);
  }
}
