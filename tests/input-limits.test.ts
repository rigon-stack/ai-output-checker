import { after, afterEach, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { app } from "../src/app.js";
import { pool } from "../src/db.js";
import { createTestKey, removeTestKeys, type TestKey } from "./helpers.js";
import { MAX_RULE_CHARS, MAX_RULES, MAX_TEXT_CHARS } from "../src/limits.js";
import { speedLimit } from "../src/limits.js";
// These tests are about the OpenRouter backup and its daily limits, not the speed limit.
speedLimit.perMinute = 1_000_000;

let server: Server;
let baseUrl: string;
let testKey: TestKey;
// Every row these tests create starts with this, so after() can remove exactly those rows.
const MARKER = "input-limits-test-";
const realFetch = globalThis.fetch;
const originalLimit = process.env.DAILY_CHECK_LIMIT;

before(async () => {
  testKey = await createTestKey();
  // The accepted requests below make real (faked-model) checks, so lift the daily limit for this file.
  process.env.DAILY_CHECK_LIMIT = "1000000";
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => mock.restoreAll());

after(async () => {
  if (originalLimit === undefined) delete process.env.DAILY_CHECK_LIMIT;
  else process.env.DAILY_CHECK_LIMIT = originalLimit;
  await pool.query("DELETE FROM checks WHERE text LIKE $1", [`${MARKER}%`]);
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  await removeTestKeys();
  await pool.end();
});

// Sends a raw body, so tests can send malformed JSON and oversized bodies too.
function postRaw(body: string) {
  return realFetch(`${baseUrl}/check`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...testKey.headers },
    body,
  });
}

// The accepted ones go to the OpenRouter backup, because there is no own server in these tests.
const post = (body: unknown) => postRaw(JSON.stringify({ ...(body as object), allow_backup: true }));

// Answers OpenRouter with a valid "pass" reply and counts the calls; the test's own requests use the real fetch.
function fakeOpenRouter() {
  let calls = 0;
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).startsWith("https://openrouter.ai/")) return realFetch(input, init);
    calls++;
    const content = '{"result": "pass", "broken": []}';
    return new Response(JSON.stringify({ model: "fake/model", choices: [{ message: { content } }] }));
  });
  return () => calls;
}

async function checksToday(): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM checks WHERE provider = 'openrouter' AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'",
  );
  return rows[0]!.count;
}

// Sends a request that must be rejected and proves it had no side effects: no database query except the
// API key lookup (so no daily-limit check and no row in checks), no model call, and today's real count unchanged.
async function expectRejected(
  body: string,
  status: 400 | 413,
  error: "invalid_input" | "input_too_large",
  message: RegExp,
) {
  const countBefore = await checksToday();
  const modelCalls = fakeOpenRouter();
  const realQuery = pool.query.bind(pool);
  const connect = mock.method(pool, "connect");
  const query = mock.method(pool, "query", (...args: Parameters<typeof pool.query>) => realQuery(...args));
  try {
    const res = await postRaw(body);
    assert.equal(res.status, status, `status for ${body.slice(0, 80)}`);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    const json = (await res.json()) as { error: string; message: string };
    assert.equal(json.error, error, `error for ${body.slice(0, 80)}`);
    assert.match(json.message, message, `message for ${body.slice(0, 80)}`);
    const queries = query.mock.calls.map((call) => String(call.arguments[0]));
    assert.equal(queries.length, 1, `database queries for ${body.slice(0, 80)}`);
    assert.match(queries[0]!, /FROM api_keys WHERE key_hash/);
    // That query's own connection and no other: a limit reservation would have taken a second one.
    assert.equal(connect.mock.callCount(), 1, `database connections for ${body.slice(0, 80)}`);
    assert.equal(modelCalls(), 0, `model calls for ${body.slice(0, 80)}`);
  } finally {
    mock.restoreAll();
  }
  assert.equal(await checksToday(), countBefore);
}

const text = `${MARKER}hello`;
const rules = ["be nice"];

test("missing, empty or wrong-type fields give 400 invalid_input naming the field", async () => {
  const cases: [unknown, RegExp][] = [
    [{}, /^text is required/],
    [{ rules }, /^text is required/],
    [{ text: 42, rules }, /^text must be a string/],
    [{ text: null, rules }, /^text must be a string/],
    [{ text: "", rules }, /^text must not be empty/],
    [{ text: "  \n\t ", rules }, /^text must not be empty/],
    [{ text }, /^rules is required/],
    [{ text, rules: "be nice" }, /^rules must be an array/],
    [{ text, rules: [] }, /^rules must contain at least 1 rule/],
    [{ text, rules: ["be nice", 7] }, /^rules\[1\] must be a string/],
    [{ text, rules: [""] }, /^rules\[0\] must not be empty/],
    [{ text, rules: ["ok", "   "] }, /^rules\[1\] must not be empty/],
    [[text, rules], /^body must be a JSON object/],
    // express.json() only accepts objects and arrays, so a bare null fails at parsing.
    [null, /^body must be a valid JSON object/],
  ];
  for (const [body, message] of cases) {
    await expectRejected(JSON.stringify(body), 400, "invalid_input", message);
  }
});

test("malformed JSON gives 400 invalid_input as JSON", async () => {
  await expectRejected('{"text": "hi", "rules": [', 400, "invalid_input", /^body must be a valid JSON object/);
});

test("a wrong type is reported as 400 even when another field is too large", async () => {
  await expectRejected(
    JSON.stringify({ text: "x".repeat(MAX_TEXT_CHARS + 1), rules: "be nice" }),
    400,
    "invalid_input",
    /^rules must be an array/,
  );
});

test("text over 2,000 characters gives 413 input_too_large", async () => {
  await expectRejected(
    JSON.stringify({ text: MARKER + "x".repeat(MAX_TEXT_CHARS + 1 - MARKER.length), rules }),
    413,
    "input_too_large",
    /^text must be at most 2000 characters/,
  );
});

test("more than 8 rules gives 413 input_too_large", async () => {
  await expectRejected(
    JSON.stringify({ text, rules: Array.from({ length: MAX_RULES + 1 }, (_, i) => `rule ${i}`) }),
    413,
    "input_too_large",
    /^rules must contain at most 8 rules/,
  );
});

test("a rule over 500 characters gives 413 input_too_large", async () => {
  await expectRejected(
    JSON.stringify({ text, rules: ["be nice", "r".repeat(MAX_RULE_CHARS + 1)] }),
    413,
    "input_too_large",
    /^rules\[1\] must be at most 500 characters/,
  );
});

test("a body over 100 KB gives 413 input_too_large as JSON, not an HTML page", async () => {
  const body = JSON.stringify({ text: "x".repeat(100 * 1024), rules });
  assert.ok(Buffer.byteLength(body) > 100 * 1024);
  await expectRejected(body, 413, "input_too_large", /^body must be at most 100kb/);
});

test("requests exactly at the limits are accepted and checked", async () => {
  const modelCalls = fakeOpenRouter();
  const atLimit = [
    { text: MARKER + "x".repeat(MAX_TEXT_CHARS - MARKER.length), rules },
    { text, rules: Array.from({ length: MAX_RULES }, (_, i) => `rule ${i}`) },
    { text, rules: ["r".repeat(MAX_RULE_CHARS)] },
    // Characters are counted as code points, so 2,000 emoji (4,000 UTF-16 units) are still allowed.
    { text: MARKER + "😀".repeat(MAX_TEXT_CHARS - MARKER.length), rules },
  ];
  for (const [i, body] of atLimit.entries()) {
    const res = await post(body);
    assert.equal(res.status, 200, `case ${i}`);
    assert.deepEqual(await res.json(), { result: "pass", reasons: [], broken: [], provider: "openrouter", model: "fake/model" });
  }
  assert.equal(modelCalls(), atLimit.length);
});
