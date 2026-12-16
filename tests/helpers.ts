import { randomUUID } from "node:crypto";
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
