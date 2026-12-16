import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import type pg from "pg";
import { pool } from "../src/db.js";
import { createKey } from "../src/keys.js";

export type TestKey = { name: string; key: string; headers: { Authorization: string } };

// Names of the keys made by this test file, so removeTestKeys() removes exactly those.
const names: string[] = [];

export function testName(): string {
  const name = `test-key-${randomUUID()}`;
  names.push(name);
  return name;
}

export const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });

// The default limit is huge so only the tests about limits ever reach one.
export async function createTestKey(dailyLimit = 1_000_000): Promise<TestKey> {
  const name = testName();
  const key = await createKey(name, dailyLimit);
  return { name, key, headers: bearer(key) };
}

// The app never deletes keys; this only cleans up after the tests, together with the checks made with them.
export async function removeTestKeys(): Promise<void> {
  await pool.query("DELETE FROM checks WHERE api_key_id IN (SELECT id FROM api_keys WHERE name = ANY($1))", [names]);
  await pool.query("DELETE FROM api_keys WHERE name = ANY($1)", [names]);
}

// Puts `handler` in front of every query of a reservation; run() sends the query to the real database.
// pool.query() also goes through pool.connect(), with a callback, and is left alone.
export function mockReservationQueries(handler: (sql: string, run: () => Promise<unknown>) => Promise<unknown>) {
  const realConnect = pool.connect.bind(pool);
  mock.method(pool, "connect", (callback?: Parameters<typeof realConnect>[0]) => {
    if (callback) return realConnect(callback);
    return realConnect().then((client: pg.PoolClient) => ({
      query: (sql: string, params?: unknown[]) => handler(sql, () => client.query(sql, params)),
      release: (err?: Error) => client.release(err),
    }));
  });
}
