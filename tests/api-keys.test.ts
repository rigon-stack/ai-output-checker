import { after, afterEach, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { app } from "../src/app.js";
import { pool } from "../src/db.js";
import { rotateKey } from "../src/keys.js";
import { bearer, createTestKey, removeTestKeys, testName } from "./helpers.js";
import { speedLimit } from "../src/limits.js";
// These tests are about the OpenRouter backup and its daily limits, not the speed limit.
speedLimit.perMinute = 1_000_000;

let server: Server;
let baseUrl: string;
const realFetch = globalThis.fetch;
const originalLimit = process.env.DAILY_CHECK_LIMIT;

before(async () => {
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  mock.restoreAll();
  if (originalLimit === undefined) delete process.env.DAILY_CHECK_LIMIT;
  else process.env.DAILY_CHECK_LIMIT = originalLimit;
});

after(async () => {
  await removeTestKeys();
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  await pool.end();
});

function post(headers: Record<string, string>, body = JSON.stringify({ text: "api-keys-test", rules: ["be nice"], allow_backup: true })) {
  return realFetch(`${baseUrl}/check`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });
}

// Answers OpenRouter with the given statuses in order, then 200, and counts the calls. Nothing reaches the real model.
function fakeOpenRouter(statuses: number[] = []) {
  let calls = 0;
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).startsWith("https://openrouter.ai/")) return realFetch(input, init);
    const status = statuses[calls++] ?? 200;
    if (status !== 200) return new Response("upstream error", { status });
    const content = '{"result": "pass", "broken": []}';
    return new Response(JSON.stringify({ model: "fake/model", choices: [{ message: { content } }] }));
  });
  return () => calls;
}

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

async function expectLimit(res: Response, error: string, limit: number) {
  assert.equal(res.status, 429);
  const body = (await res.json()) as { error: string; limit: number };
  assert.equal(body.error, error);
  assert.equal(body.limit, limit);
  const retryAfter = Number(res.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 86400);
}

test("missing, wrong and revoked keys all get the same 401, with no model call and no row", async () => {
  await allowTotal(1000);
  const old = await createTestKey();
  await rotateKey(old.name);
  const modelCalls = fakeOpenRouter();
  const countBefore = await totalToday();

  const attempts: Record<string, string>[] = [
    {},
    { Authorization: old.key }, // no "Bearer"
    { Authorization: "Bearer " },
    bearer("aoc_wrong"),
    old.headers, // revoked
  ];
  for (const headers of attempts) {
    const res = await post(headers);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "invalid_api_key", message: "Missing or invalid API key" });
  }
  assert.equal(modelCalls(), 0);
  assert.equal(await totalToday(), countBefore);
});

test("the key is checked before the body is parsed", async () => {
  for (const body of ['{"text": ', JSON.stringify({ text: "x".repeat(200 * 1024) })]) {
    const res = await post({}, body);
    assert.equal(res.status, 401);
  }
});

test("GET /health needs no key", async () => {
  assert.equal((await realFetch(`${baseUrl}/health`)).status, 200);
});

test("a valid key gives 200 and the row records which key made it", async () => {
  await allowTotal(10);
  const anna = await createTestKey();
  fakeOpenRouter();

  const res = await post(anna.headers);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { result: "pass", reasons: [], broken: [], provider: "openrouter", model: "fake/model" });
  const { rows } = await pool.query(
    "SELECT api_keys.name FROM checks JOIN api_keys ON api_keys.id = checks.api_key_id WHERE api_keys.name = $1",
    [anna.name],
  );
  assert.deepEqual(rows, [{ name: anna.name }]);
});

test("the limit per person stops that person only", async () => {
  await allowTotal(10);
  const anna = await createTestKey(1);
  const ben = await createTestKey(1);
  const modelCalls = fakeOpenRouter();

  assert.equal((await post(anna.headers)).status, 200);
  await expectLimit(await post(anna.headers), "key_daily_limit_reached", 1);
  assert.equal(modelCalls(), 1);

  // Anna's use didn't reduce Ben's own limit.
  assert.equal((await post(ben.headers)).status, 200);
  assert.equal(modelCalls(), 2);
});

test("the total limit covers all keys together", async () => {
  await allowTotal(1);
  const anna = await createTestKey();
  const ben = await createTestKey();
  const modelCalls = fakeOpenRouter();

  assert.equal((await post(anna.headers)).status, 200);
  await expectLimit(await post(ben.headers), "daily_limit_reached", Number(process.env.DAILY_CHECK_LIMIT));
  assert.equal(modelCalls(), 1);
});

test("a failed call counts for the person, and the limit is re-checked before a retry", async () => {
  await allowTotal(10);
  const anna = await createTestKey(1);
  const modelCalls = fakeOpenRouter([503]);

  await expectLimit(await post(anna.headers), "key_daily_limit_reached", 1);
  assert.equal(modelCalls(), 1);
  const { rows } = await pool.query(
    "SELECT status FROM checks JOIN api_keys ON api_keys.id = checks.api_key_id WHERE api_keys.name = $1",
    [anna.name],
  );
  assert.deepEqual(rows, [{ status: "failed" }]);
});

test("rotating stops the old key and keeps the limit and the count", async () => {
  await allowTotal(10);
  const anna = await createTestKey(2);
  fakeOpenRouter();
  assert.equal((await post(anna.headers)).status, 200);

  const newHeaders = bearer(await rotateKey(anna.name));
  assert.equal((await post(anna.headers)).status, 401);
  assert.equal((await post(newHeaders)).status, 200);
  // One check with each key: the person is at their limit of 2.
  await expectLimit(await post(newHeaders), "key_daily_limit_reached", 2);

  const { rows } = await pool.query(
    "SELECT daily_limit, revoked_at IS NULL AS active FROM api_keys WHERE name = $1 ORDER BY id",
    [anna.name],
  );
  assert.deepEqual(rows, [
    { daily_limit: 2, active: false },
    { daily_limit: 2, active: true },
  ]);
});

// Runs the real command line, as `npm run create-key` / `rotate-key` do. The environment is inherited.
function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["--import", "tsx", "src/keys-cli.ts", ...args], (err, stdout, stderr) => {
      resolve({ code: err ? Number(err.code) : 0, stdout, stderr });
    });
  });
}

async function keyRows(name: string) {
  const { rows } = await pool.query("SELECT * FROM api_keys WHERE name = $1 ORDER BY id", [name]);
  return rows;
}

test("create-key prints the key once and stores only its hash", async () => {
  const name = testName();
  const { code, stdout } = await cli("create", name);
  assert.equal(code, 0);
  const printed = stdout.match(/aoc_[A-Za-z0-9_-]+/g) ?? [];
  assert.equal(printed.length, 1);
  const key = printed[0]!;
  assert.equal(Buffer.from(key.slice(4), "base64url").length, 32);

  const [row] = await keyRows(name);
  assert.equal(row.key_hash, createHash("sha256").update(key).digest("hex"));
  assert.equal(row.key_prefix, key.slice(0, 8));
  assert.equal(row.daily_limit, 20);
  assert.equal(row.revoked_at, null);
  assert.ok(!JSON.stringify(row).includes(key));
});

test("create-key --limit sets the limit, and a second active key for the name is an error", async () => {
  const name = testName();
  assert.equal((await cli("create", name, "--limit", "10")).code, 0);

  const second = await cli("create", name);
  assert.equal(second.code, 1);
  assert.match(second.stderr, /already has an active key/);
  assert.equal(second.stdout, "");
  const rows = await keyRows(name);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].daily_limit, 10);
});

test("rotate-key without an active key is an error and creates nothing", async () => {
  const name = testName();
  const result = await cli("rotate", name);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /has no active key/);
  assert.equal(result.stdout, "");
  assert.deepEqual(await keyRows(name), []);
});

test("bad command arguments are errors and create nothing", async () => {
  const name = testName();
  for (const args of [["create"], ["create", name, "--limit", "-1"], ["create", name, "--limit", "ten"], ["create", name, "extra"]]) {
    assert.equal((await cli(...args)).code, 1, args.join(" "));
  }
  assert.deepEqual(await keyRows(name), []);
});
