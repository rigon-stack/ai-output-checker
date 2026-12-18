import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { pool } from "./db.js";

const KEY_START = "aoc_";
const PREFIX_CHARS = 8;
const UNIQUE_VIOLATION = "23505";

export type ApiKey = { id: string; name: string; dailyLimit: number };

// The web page's own row, made by migration 006. All visitors share its daily limit; it never has a real key.
export const WEBSITE_KEY_NAME = "website";
// Not a SHA-256 hex string, so findActiveKey can never match it.
const WEBSITE_KEY_HASH = "website:no-key";

// A problem the person running a key command can fix; the CLI prints just the message.
export class KeyError extends Error {
  override name = "KeyError";
}

// The keys are 32 random bytes, so a plain SHA-256 is enough: there is nothing to guess.
export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

// Inserts a new key for name and returns it. This return value is the only copy of the full key.
async function insertKey(db: pg.Pool | pg.PoolClient, name: string, dailyLimit?: number): Promise<string> {
  const key = KEY_START + randomBytes(32).toString("base64url");
  // Without a limit the column is left out, so the database default applies.
  const columns = ["name", "key_hash", "key_prefix"];
  const values: unknown[] = [name, hashKey(key), key.slice(0, PREFIX_CHARS)];
  if (dailyLimit !== undefined) {
    columns.push("daily_limit");
    values.push(dailyLimit);
  }
  const placeholders = values.map((_, i) => `$${i + 1}`).join(", ");
  await db.query(`INSERT INTO api_keys (${columns.join(", ")}) VALUES (${placeholders})`, values);
  return key;
}

// The website's name can never get a real key, or that key would use the web page's limit.
function refuseWebsiteName(name: string): void {
  if (name === WEBSITE_KEY_NAME) {
    throw new KeyError(`"${WEBSITE_KEY_NAME}" is reserved for the web page and can't have a key.`);
  }
}

export async function createKey(name: string, dailyLimit?: number): Promise<string> {
  refuseWebsiteName(name);
  try {
    return await insertKey(pool, name, dailyLimit);
  } catch (err) {
    const { code, constraint } = err as { code?: string; constraint?: string };
    if (code === UNIQUE_VIOLATION && constraint === "api_keys_one_active_per_name") {
      throw new KeyError(`"${name}" already has an active key. Use rotate-key to replace it.`);
    }
    throw err;
  }
}

// Revokes the active key and creates its replacement with the same limit, in one transaction.
export async function rotateKey(name: string): Promise<string> {
  refuseWebsiteName(name);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ daily_limit: number }>(
      "UPDATE api_keys SET revoked_at = now() WHERE name = $1 AND revoked_at IS NULL RETURNING daily_limit",
      [name],
    );
    if (!rows[0]) throw new KeyError(`"${name}" has no active key. Use create-key to make one.`);
    const key = await insertKey(client, name, rows[0].daily_limit);
    await client.query("COMMIT");
    return key;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// The active key matching this full key, or null if it is unknown or revoked.
export async function findActiveKey(key: string): Promise<ApiKey | null> {
  const { rows } = await pool.query<{ id: string; name: string; daily_limit: number }>(
    "SELECT id, name, daily_limit FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL",
    [hashKey(key)],
  );
  const row = rows[0];
  return row ? { id: row.id, name: row.name, dailyLimit: row.daily_limit } : null;
}

// The web page's row, or null if migration 006 hasn't run (or the row was revoked).
export async function loadWebsiteKey(): Promise<ApiKey | null> {
  const { rows } = await pool.query<{ id: string; name: string; daily_limit: number }>(
    "SELECT id, name, daily_limit FROM api_keys WHERE name = $1 AND key_hash = $2 AND revoked_at IS NULL",
    [WEBSITE_KEY_NAME, WEBSITE_KEY_HASH],
  );
  const row = rows[0];
  return row ? { id: row.id, name: row.name, dailyLimit: row.daily_limit } : null;
}
