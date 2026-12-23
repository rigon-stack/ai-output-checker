import { after, afterEach, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { app } from "../src/app.js";
import { pool } from "../src/db.js";
import { createTestKey, mockReservationQueries, removeTestKeys, type TestKey } from "./helpers.js";
import { speedLimit } from "../src/limits.js";
// These tests are about the OpenRouter backup and its daily limits, not the speed limit.
speedLimit.perMinute = 1_000_000;

let server: Server;
let baseUrl: string;
const realFetch = globalThis.fetch;
const originalLimit = process.env.DAILY_CHECK_LIMIT;

before(async () => {
  server = await new Promise<Server>((resolve) => {
    // Bound to the address the test connects to, so no other program on that port can answer instead.
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  mock.restoreAll();
  if (originalLimit === undefined) delete process.env.DAILY_CHECK_LIMIT;
  else process.env.DAILY_CHECK_LIMIT = originalLimit;
  // Each test starts without the rows of the ones before it.
  await removeTestKeys();
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  await pool.end();
});

function post(key: TestKey, text = "strict-limits-test", rules = ["be nice"]) {
  return realFetch(`${baseUrl}/check`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...key.headers },
    body: JSON.stringify({ text, rules, allow_backup: true }),
  });
}

const goodReply = () =>
  new Response(
    JSON.stringify({ model: "fake/model", choices: [{ message: { content: '{"result": "pass", "broken": []}' } }] }),
  );

// Replaces the model with `answer` and counts the calls. Nothing reaches the real model.
function fakeModel(answer: (call: number) => Response | Promise<Response> = goodReply) {
  let calls = 0;
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).startsWith("https://openrouter.ai/")) return realFetch(input, init);
    return answer(calls++);
  });
  return () => calls;
}

// A model call that takes a moment, so that requests sent together overlap.
const slowReply = () => new Promise<Response>((resolve) => setTimeout(() => resolve(goodReply()), 100));

async function totalToday(): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM checks WHERE provider = 'openrouter' AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'",
  );
  return rows[0]!.count;
}

// Allows exactly `extra` more checks today for all keys together, whatever is already in the database.
async function allowTotal(extra: number) {
  process.env.DAILY_CHECK_LIMIT = String((await totalToday()) + extra);
}

async function statuses(...keys: TestKey[]): Promise<string[]> {
  const { rows } = await pool.query<{ status: string }>(
    `SELECT status FROM checks JOIN api_keys ON api_keys.id = checks.api_key_id
     WHERE api_keys.name = ANY($1) ORDER BY checks.id`,
    [keys.map((key) => key.name)],
  );
  return rows.map((row) => row.status);
}

// How many responses had each status and error code, e.g. { "200": 20, "429 daily_limit_reached": 80 }.
async function tally(responses: Response[]) {
  const counts: Record<string, number> = {};
  for (const res of responses) {
    const { error } = (await res.json()) as { error?: string };
    const outcome = error ? `${res.status} ${error}` : String(res.status);
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  return counts;
}

test("100 requests at once with one key, limit 20: exactly 20 model calls and 20 rows", async () => {
  await allowTotal(50);
  const anna = await createTestKey(20);
  const modelCalls = fakeModel(slowReply);

  const responses = await Promise.all(Array.from({ length: 100 }, () => post(anna)));

  assert.deepEqual(await tally(responses), { "200": 20, "429 key_daily_limit_reached": 80 });
  assert.equal(modelCalls(), 20);
  assert.deepEqual(await statuses(anna), Array(20).fill("ok"));
});

test("several keys at once never pass the total limit", async () => {
  await allowTotal(10);
  const keys = await Promise.all(Array.from({ length: 5 }, () => createTestKey()));
  const modelCalls = fakeModel(slowReply);

  const responses = await Promise.all(Array.from({ length: 50 }, (_, i) => post(keys[i % keys.length]!)));

  assert.deepEqual(await tally(responses), { "200": 10, "429 daily_limit_reached": 40 });
  assert.equal(modelCalls(), 10);
  assert.equal((await statuses(...keys)).length, 10);
});

test("the lock isn't held during the model call, and pending rows count", async () => {
  await allowTotal(10);
  const anna = await createTestKey(2);
  // Both model calls stay open until the test releases them.
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let bothStarted = () => {};
  const started = new Promise<void>((resolve) => (bothStarted = resolve));
  const modelCalls = fakeModel(async (call) => {
    if (call === 1) bothStarted();
    await released;
    return goodReply();
  });

  const running = [post(anna), post(anna)];
  let timer: NodeJS.Timeout | undefined;
  try {
    // If the lock were held during a call, the second call could not start while the first is open.
    await Promise.race([
      started,
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("second call never started")), 5000))),
    ]);
    assert.deepEqual(await statuses(anna), ["pending", "pending"]);
    assert.deepEqual(await tally([await post(anna)]), { "429 key_daily_limit_reached": 1 });
    assert.equal(modelCalls(), 2);
  } finally {
    clearTimeout(timer);
    release();
    await Promise.all(running);
  }
  assert.deepEqual(await statuses(anna), ["ok", "ok"]);
});

test("\\u0000 or an unpaired surrogate in text or a rule: 400, no model call, no row", async () => {
  await allowTotal(10);
  const anna = await createTestKey();
  const modelCalls = fakeModel();

  for (const bad of ["a\u0000b", "a\uD800b", "a\uDC00"]) {
    for (const [field, res] of [
      ["text", await post(anna, bad)],
      ["rules[1]", await post(anna, "fine", ["be nice", bad])],
    ] as const) {
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), {
        error: "invalid_input",
        message: `${field} must not contain \\u0000 or unpaired surrogate characters`,
      });
    }
  }
  assert.equal(modelCalls(), 0);
  assert.deepEqual(await statuses(anna), []);
  // A proper surrogate pair (an emoji) is still fine.
  assert.equal((await post(anna, "hi 😀", ["no 😀"])).status, 200);
});

test("a failed reservation gives 500, no model call and no row, and releases the lock", async () => {
  await allowTotal(10);
  const anna = await createTestKey();
  const modelCalls = fakeModel();
  mock.method(console, "error", () => {});

  for (const failing of ["pg_advisory_xact_lock", "count(*)", "INSERT", "COMMIT"]) {
    mockReservationQueries(async (sql, run) => {
      if (sql.includes(failing)) throw new Error("db down");
      return run();
    });
    assert.equal((await post(anna)).status, 500, failing);
    (pool.connect as unknown as ReturnType<typeof mock.fn>).mock.restore();
  }
  assert.equal(modelCalls(), 0);
  assert.deepEqual(await statuses(anna), []);
  assert.equal((await post(anna)).status, 200);
});

test("a failed first try and a good retry leave one failed and one ok row, none pending", async () => {
  await allowTotal(10);
  const anna = await createTestKey();
  fakeModel((call) => (call === 0 ? new Response("upstream error", { status: 503 }) : goodReply()));
  mock.method(console, "warn", () => {});

  assert.equal((await post(anna, `strict-limits-test-${randomUUID()}`)).status, 200);
  assert.deepEqual(await statuses(anna), ["failed", "ok"]);
});

test("a failed final update gives 500 and the row stays pending", async () => {
  await allowTotal(10);
  const anna = await createTestKey(1);
  const modelCalls = fakeModel();
  mock.method(console, "error", () => {});
  const realQuery = pool.query.bind(pool);
  mock.method(pool, "query", async (sql: string, params?: unknown[]) => {
    if (sql.startsWith("UPDATE checks")) throw new Error("db down");
    return realQuery(sql, params);
  });

  assert.equal((await post(anna)).status, 500);
  assert.deepEqual(await statuses(anna), ["pending"]);
  // The pending row still uses up the limit.
  assert.equal((await post(anna)).status, 429);
  assert.equal(modelCalls(), 1);
});
