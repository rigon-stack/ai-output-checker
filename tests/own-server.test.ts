// Checks on our own server, through a fake gate: the web routes, POST /check, the saved rows, and what never leaks.
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { app } from "../src/app.js";
import { pool } from "../src/db.js";
import type { GateCheck } from "../src/gate.js";
import { speedLimit } from "../src/limits.js";
import { apiTiming, recordCheck } from "../src/own-checks.js";
import { FakeGate, GATE_SECRET, MODELS, type View } from "./fake-gate.js";
import { createTestKey, removeTestKeys, type TestKey } from "./helpers.js";

// The speed limit has its own tests (speed-limit.test.ts).
speedLimit.perMinute = 1_000_000;
// POST /check reads every 10 ms here instead of every second, and gives up after 2 s instead of 200.
Object.assign(apiTiming, { pollMs: 10, totalMs: 2_000 });

let server: Server;
let baseUrl: string;
let gate: FakeGate;
let apiKey: TestKey;
const realFetch = globalThis.fetch;
const MARKER = "own-server-test-";
const RULES = ["no kg", "no Wegovy"];
const WEBSITE = "name = 'website' AND key_hash = 'website:no-key'";
// The visitor's address in the Vercel test; it must never show up anywhere.
const VISITOR_IP = "203.0.113.77";
const WRONG_SECRET = "a-wrong-secret-that-must-not-leak-9876543210";

// Every answer body and every log line, for the test that nothing leaks.
const answers: string[] = [];
const logs: string[] = [];
const realConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };

before(async () => {
  gate = await new FakeGate().start();
  for (const name of ["log", "info", "warn", "error"] as const) {
    console[name] = (...args: unknown[]) => void logs.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(" "));
  }
  apiKey = await createTestKey();
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The daily limits are tested on their own; here they must not get in the way unless a test sets them.
  process.env.DAILY_CHECK_LIMIT = "1000000";
});

let modelCalls: () => number;
beforeEach(() => {
  gate.reset();
  process.env.GATE_URL = gate.url;
  process.env.GATE_SECRET = GATE_SECRET;
  delete process.env.VERCEL;
  modelCalls = fakeOpenRouter();
});

afterEach(() => mock.restoreAll());

after(async () => {
  Object.assign(console, realConsole);
  await pool.query("DELETE FROM checks WHERE text LIKE $1", [`${MARKER}%`]);
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  await gate.stop();
  await removeTestKeys();
  await pool.end();
});

const marked = (rest = "Lose 10 kg now") => `${MARKER}${randomUUID()} ${rest}`;

// Answers OpenRouter with a pass and counts the calls; nothing reaches the real model.
function fakeOpenRouter(onCall: () => void = () => {}) {
  let calls = 0;
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).startsWith("https://openrouter.ai/")) return realFetch(input, init);
    calls++;
    onCall();
    const content = '{"result": "pass", "broken": []}';
    return new Response(JSON.stringify({ model: "fake/model", choices: [{ message: { content } }] }));
  });
  return () => calls;
}

type Body = Record<string, any>;
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await realFetch(baseUrl + path, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  answers.push(text);
  return { status: res.status, headers: res.headers, body: JSON.parse(text) as Body };
}

const start = (body: Body, headers?: Record<string, string>) => call("POST", "/web/checks", body, headers);
const read = (id: string) => call("GET", `/web/checks/${id}`);
const explain = (id: string) => call("POST", `/web/checks/${id}/explain`);
const leaveCheck = (id: string) => call("DELETE", `/web/checks/${id}`);
const webStatus = () => call("GET", "/web/status");
const apiCheck = (body: Body, key = apiKey) => call("POST", "/check", body, key.headers);

async function row(jobId: string) {
  const { rows } = await pool.query(
    "SELECT provider, status, result, broken, reasons, model FROM checks WHERE job_id = $1",
    [jobId],
  );
  return rows[0];
}

async function rowsWithText(text: string): Promise<number> {
  const { rows } = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM checks WHERE text = $1", [text]);
  return rows[0]!.count;
}

// Sets the website's limit so exactly `extra` more OpenRouter checks are allowed today, and puts it back after.
async function withWebsiteLimit(extra: number, fn: () => Promise<void>): Promise<void> {
  const { rows } = await pool.query<{ daily_limit: number }>(`SELECT daily_limit FROM api_keys WHERE ${WEBSITE}`);
  const original = rows[0]!.daily_limit;
  const used = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM checks WHERE provider = 'openrouter'
     AND api_key_id = (SELECT id FROM api_keys WHERE ${WEBSITE})
     AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
  );
  await pool.query(`UPDATE api_keys SET daily_limit = $1 WHERE ${WEBSITE}`, [used.rows[0]!.count + extra]);
  try {
    await fn();
  } finally {
    await pool.query(`UPDATE api_keys SET daily_limit = $1 WHERE ${WEBSITE}`, [original]);
  }
}

const EXPLAINING: View = { state: "explaining", place: 0, waitSeconds: 0, result: "flag", broken: [0] };
const DONE_FLAG: View = {
  ...EXPLAINING,
  state: "done",
  details: [{ rule: 0, words: "KG", reason: "  It promises a weight loss in kg.  " }],
};
const DONE_PASS: View = { state: "done", place: 0, waitSeconds: 0, result: "pass", broken: [] };
const PARTIAL: View = { ...EXPLAINING, state: "partial", error: "model_error" };
const SLOTS = [{ rule: 0, reason: null, words: null }];
const EXPLAINED = [{ rule: 0, reason: "It promises a weight loss in kg.", words: "kg" }];

/* ---------- 4. the full way ---------- */

test("the full way: waiting, deciding, explaining, done, with the row saved at each step", async () => {
  gate.nextSteps = [{ state: "waiting", place: 2, waitSeconds: 7 }];
  const made = await start({ text: marked(), rules: RULES });
  assert.equal(made.status, 202);
  assert.equal(made.headers.get("cache-control"), "no-store");
  const { id } = made.body;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(
    { ...made.body, checksLeft: typeof made.body.checksLeft, limit: typeof made.body.limit, resetsAt: typeof made.body.resetsAt },
    { id, state: "waiting", place: 2, waitSeconds: 7, provider: "own", checksLeft: "number", limit: "number", resetsAt: "string" },
  );
  assert.deepEqual(await row(id), { provider: "own", status: "pending", result: null, broken: null, reasons: [], model: null });

  gate.set(id, { state: "deciding", place: 0, waitSeconds: 0 });
  const deciding = await read(id);
  assert.equal(deciding.status, 200);
  assert.equal(deciding.body.state, "deciding");
  assert.equal(deciding.headers.get("cache-control"), "no-store");
  assert.equal((await row(id)).status, "pending");

  // Pass or flag is saved as soon as it is known; the words and reasons are not there yet.
  gate.set(id, EXPLAINING);
  const explaining = await read(id);
  assert.deepEqual(
    { state: explaining.body.state, result: explaining.body.result, broken: explaining.body.broken, reasons: explaining.body.reasons },
    { state: "explaining", result: "flag", broken: SLOTS, reasons: [] },
  );
  assert.deepEqual(await row(id), { provider: "own", status: "ok", result: "flag", broken: SLOTS, reasons: [], model: "d3:4b" });

  // The words are looked up in the text ("KG" -> "kg"), the reason is trimmed.
  gate.set(id, DONE_FLAG);
  const done = await read(id);
  assert.deepEqual(
    { state: done.body.state, result: done.body.result, broken: done.body.broken, reasons: done.body.reasons, model: done.body.model },
    { state: "done", result: "flag", broken: EXPLAINED, reasons: [EXPLAINED[0]!.reason], model: "d3:4b + gemma4:e4b" },
  );
  assert.deepEqual(await row(id), {
    provider: "own",
    status: "ok",
    result: "flag",
    broken: EXPLAINED,
    reasons: [EXPLAINED[0]!.reason],
    model: "d3:4b + gemma4:e4b",
  });
  // Only the gate was asked; nothing went to OpenRouter.
  assert.equal(modelCalls(), 0);
  assert.ok(gate.seen.every((s) => s.authorized));
});

test("a pass is saved with the decider only", async () => {
  gate.nextSteps = [{ state: "deciding", place: 0, waitSeconds: 0 }];
  const { body } = await start({ text: marked("All fine"), rules: RULES });
  gate.set(body.id, DONE_PASS);
  const done = await read(body.id);
  assert.deepEqual(
    { state: done.body.state, result: done.body.result, broken: done.body.broken, reasons: done.body.reasons },
    { state: "done", result: "pass", broken: [], reasons: [] },
  );
  assert.deepEqual(await row(body.id), { provider: "own", status: "ok", result: "pass", broken: [], reasons: [], model: "d3:4b" });
});

test("partial, then explain again fills in the words and reasons", async () => {
  const { body } = await start({ text: marked(), rules: RULES });
  const { id } = body;
  gate.set(id, PARTIAL);
  const partial = await read(id);
  assert.deepEqual({ state: partial.body.state, broken: partial.body.broken }, { state: "partial", broken: SLOTS });
  assert.equal((await row(id)).status, "ok");

  // A flag without reasons is not final: the gate is asked again, so explain again works.
  const again = await explain(id);
  assert.equal(again.status, 202);
  assert.equal(again.body.state, "explaining");
  assert.equal(again.body.provider, "own");
  gate.set(id, DONE_FLAG);
  assert.equal((await read(id)).body.state, "done");
  assert.deepEqual((await row(id)).broken, EXPLAINED);

  // Nothing left to explain: 409. The gate forgot it: 410.
  assert.equal((await explain(id)).status, 409);
  gate.forget(id);
  const expired = await explain(id);
  assert.deepEqual([expired.status, expired.body.error], [410, "check_expired"]);
});

/* ---------- 5. the gate restarts ---------- */

test("the gate restarts before pass or flag: the row fails with server_stopped", async () => {
  const { body } = await start({ text: marked(), rules: RULES });
  gate.forget(body.id);
  const gone = await read(body.id);
  assert.equal(gone.status, 200);
  assert.deepEqual({ state: gone.body.state, error: gone.body.error }, { state: "failed", error: "server_stopped" });
  assert.equal((await row(body.id)).status, "failed");
});

test("the gate restarts after pass or flag: partial from the row, and the row stays", async () => {
  const { body } = await start({ text: marked(), rules: RULES });
  gate.set(body.id, EXPLAINING);
  await read(body.id);
  const saved = await row(body.id);
  gate.forget(body.id);
  const answer = await read(body.id);
  assert.deepEqual(
    { state: answer.body.state, result: answer.body.result, broken: answer.body.broken },
    { state: "partial", result: "flag", broken: SLOTS },
  );
  assert.deepEqual(await row(body.id), saved);

  // A finished check the gate forgot is answered from the row as done.
  const other = await start({ text: marked(), rules: RULES });
  gate.set(other.body.id, DONE_FLAG);
  await read(other.body.id);
  gate.forget(other.body.id);
  const fromRow = await read(other.body.id);
  assert.deepEqual({ state: fromRow.body.state, broken: fromRow.body.broken }, { state: "done", broken: EXPLAINED });
});

test("the gate says failed: the row fails, with the gate's reason", async () => {
  for (const [gateError, ours] of [["too_long", "too_long"], ["server_down", "server_stopped"], ["model_error", "model_error"]]) {
    const { body } = await start({ text: marked(), rules: RULES });
    gate.set(body.id, { state: "failed", place: 0, waitSeconds: 0, error: gateError });
    const failed = await read(body.id);
    assert.deepEqual({ state: failed.body.state, error: failed.body.error }, { state: "failed", error: ours });
    assert.equal((await row(body.id)).status, "failed");
  }
});

/* ---------- 6. one failed read ---------- */

test("one failed read leaves the row alone, and the next read works", async () => {
  const { body } = await start({ text: marked(), rules: RULES });
  const before = await row(body.id);
  for (const hiccup of [{ status: 502, body: { error: "bad_gateway" } }, { status: 200, raw: "<html>oops</html>" }]) {
    gate.interrupt = [hiccup];
    const failed = await read(body.id);
    assert.deepEqual([failed.status, failed.body.error, failed.body.provider], [503, "server_unreachable", "own"]);
    assert.deepEqual(await row(body.id), before);
  }
  gate.set(body.id, EXPLAINING);
  const next = await read(body.id);
  assert.equal(next.body.state, "explaining");
  assert.equal((await row(body.id)).status, "ok");
});

/* ---------- 7. reads at the same time, and old states arriving late ---------- */

test("two reads at the same moment, and an old state after a newer one, never undo anything", async () => {
  const { body } = await start({ text: marked(), rules: RULES });
  gate.set(body.id, DONE_FLAG);
  const both = await Promise.all([read(body.id), read(body.id), read(body.id)]);
  assert.ok(both.every((r) => r.status === 200 && r.body.state === "done"));
  const done = await row(body.id);
  assert.deepEqual(done.broken, EXPLAINED);

  // The gate's answer to an earlier read arrives late: explaining, waiting, failed. The row keeps the newer state.
  const check = (fields: View): GateCheck =>
    ({ id: body.id, place: 0, waitSeconds: 0, result: null, broken: null, details: null, error: null, models: MODELS, ...fields }) as GateCheck;
  await recordCheck(check({ state: "explaining", result: "flag", broken: [0] }), true);
  await recordCheck(check({ state: "partial", result: "flag", broken: [0], error: "model_error" }), true);
  await recordCheck(check({ state: "failed", error: "server_down" }), true);
  assert.deepEqual(await row(body.id), done);
  gate.set(body.id, EXPLAINING);
  await read(body.id);
  assert.deepEqual(await row(body.id), done);

  // The same at the same moment: pass or flag and the reasons racing, many times.
  const second = await start({ text: marked(), rules: RULES });
  const flag = check({ id: second.body.id, state: "explaining", result: "flag", broken: [0] });
  const full = check({ id: second.body.id, state: "done", result: "flag", broken: [0], details: EXPLAINED });
  await Promise.all([recordCheck(full, true), recordCheck(flag, true), recordCheck(flag, true), recordCheck(full, true), recordCheck(flag, true)]);
  assert.deepEqual((await row(second.body.id)).broken, EXPLAINED);
});

/* ---------- leaving ---------- */

test("leaving: the gate drops the check, and the row becomes left only without an answer", async () => {
  const waiting = await start({ text: marked(), rules: RULES });
  const left = await leaveCheck(waiting.body.id);
  assert.deepEqual([left.status, left.body.left, left.body.provider], [200, true, "own"]);
  assert.equal(gate.count("DELETE", `/jobs/${waiting.body.id}`), 1);
  assert.equal((await row(waiting.body.id)).status, "left");

  const finished = await start({ text: marked(), rules: RULES });
  gate.set(finished.body.id, DONE_PASS);
  await read(finished.body.id);
  await leaveCheck(finished.body.id);
  assert.equal((await row(finished.body.id)).status, "ok");
});

test("unknown ids: 404 and the gate isn't asked", async () => {
  // "1" is what an OpenRouter row's own id looks like; those can never be reached here.
  for (const id of ["not-a-uuid", randomUUID(), "1", `${randomUUID()}x`]) {
    for (const answer of [await read(id), await explain(id), await leaveCheck(id)]) {
      assert.ok(answer.status === 404, `${id}: ${answer.status}`);
    }
  }
  assert.equal(gate.seen.length, 0);
});

test("own checks left pending for 10 minutes become left; OpenRouter rows are never touched", async () => {
  const own = await start({ text: marked(), rules: RULES });
  const oldText = marked();
  await pool.query("INSERT INTO checks (text, rules, status, created_at) VALUES ($1, '[]', 'pending', now() - interval '1 hour')", [oldText]);
  await pool.query("UPDATE checks SET created_at = now() - interval '11 minutes' WHERE job_id = $1", [own.body.id]);
  await start({ text: marked(), rules: RULES });
  assert.equal((await row(own.body.id)).status, "left");
  const { rows } = await pool.query("SELECT status FROM checks WHERE text = $1", [oldText]);
  assert.deepEqual(rows, [{ status: "pending" }]);

  // A failing clean-up is logged, and the check still starts.
  const realQuery = pool.query.bind(pool);
  mock.method(pool, "query", async (sql: string, params?: unknown[]) => {
    if (sql.includes("SET status = 'left'")) throw new Error("db hiccup");
    return realQuery(sql, params);
  });
  const before = logs.length;
  assert.equal((await start({ text: marked(), rules: RULES })).status, 202);
  assert.ok(logs.slice(before).some((line) => line.includes("Failed to mark old pending own checks")));
});

test("if saving the row fails, the gate drops the check and the answer is 500", async () => {
  const realQuery = pool.query.bind(pool);
  mock.method(pool, "query", async (sql: string, params?: unknown[]) => {
    if (sql.startsWith("INSERT INTO checks")) throw new Error("db down");
    return realQuery(sql, params);
  });
  const text = marked();
  const failed = await start({ text, rules: RULES });
  assert.deepEqual([failed.status, failed.body.provider], [500, "own"]);
  assert.equal(gate.count("POST", "/jobs"), 1);
  assert.equal(gate.count("DELETE", "/jobs/"), 1);
  assert.equal(gate.jobs.size, 0);
});

/* ---------- 1. own checks and the daily limits ---------- */

test("own checks never count toward any daily limit; OpenRouter checks still do", async () => {
  await withWebsiteLimit(1, async () => {
    assert.equal((await webStatus()).body.checksLeft, 1);
    for (let i = 0; i < 3; i++) {
      const own = await start({ text: marked(), rules: RULES });
      assert.equal(own.status, 202);
      assert.equal(own.body.checksLeft, 1);
      gate.set(own.body.id, DONE_PASS);
      assert.equal((await read(own.body.id)).body.checksLeft, 1);
    }
    assert.equal((await webStatus()).body.checksLeft, 1);

    // Our server is down, so the visitor may use the backup: that one counts.
    gate.status.ready = false;
    const backup = await start({ text: marked(), rules: RULES, provider: "openrouter" });
    assert.equal(backup.status, 200);
    assert.equal(backup.body.checksLeft, 0);
    const limited = await start({ text: marked(), rules: RULES, provider: "openrouter" });
    assert.deepEqual([limited.status, limited.body.error], [429, "key_daily_limit_reached"]);
    assert.equal(modelCalls(), 1);

    // The backup is used up, our own server isn't.
    gate.status.ready = true;
    assert.equal((await start({ text: marked(), rules: RULES })).status, 202);
  });

  // A key with a limit of 0 can't use the backup, but can use our own server.
  const noBackup = await createTestKey(0);
  gate.nextSteps = [{ state: "waiting" }, DONE_PASS];
  const own = await apiCheck({ text: marked(), rules: RULES }, noBackup);
  assert.deepEqual([own.status, own.body.provider], [200, "own"]);
  gate.status.ready = false;
  const backup = await apiCheck({ text: marked(), rules: RULES, allow_backup: true }, noBackup);
  assert.deepEqual([backup.status, backup.body.error], [429, "key_daily_limit_reached"]);
  assert.equal(modelCalls(), 1);
});

/* ---------- 2. down and busy ---------- */

test("down and busy: no row and no request to OpenRouter, on the web and on /check without allow_backup", async () => {
  const cases: [string, () => void, number, string][] = [
    ["not ready", () => (gate.status.ready = false), 503, "server_down"],
    ["5xx", () => (gate.createAnswer = { status: 500, body: { error: "internal_error" } }), 503, "server_down"],
    ["no gate", () => (process.env.GATE_URL = "http://127.0.0.1:1"), 503, "server_down"],
    ["busy", () => Object.assign(gate.status, { busy: true, waitSeconds: 95 }), 503, "busy"],
  ];
  for (const [name, setUp, status, error] of cases) {
    gate.reset();
    process.env.GATE_URL = gate.url;
    setUp();
    const text = marked();
    const web = await start({ text, rules: RULES });
    const api = await apiCheck({ text, rules: RULES });
    for (const answer of [web, api]) {
      assert.deepEqual([answer.status, answer.body.error], [status, error], name);
      if (error === "busy") {
        assert.equal(answer.body.waitSeconds, 95);
        assert.equal(answer.headers.get("retry-after"), "95");
      }
    }
    assert.equal(web.body.provider, "own");
    assert.equal(await rowsWithText(text), 0, name);
  }
  assert.equal(modelCalls(), 0);
});

/* ---------- 3. provider: openrouter ---------- */

test('provider "openrouter" is refused while our server is up, and works when it is down or busy', async () => {
  const refused = await start({ text: marked(), rules: RULES, provider: "openrouter" });
  assert.deepEqual([refused.status, refused.body.error, refused.body.provider], [409, "own_server_available", "openrouter"]);
  assert.equal(modelCalls(), 0);

  for (const setUp of [() => (gate.status.busy = true), () => (gate.status.ready = false), () => (process.env.GATE_URL = "")]) {
    gate.reset();
    process.env.GATE_URL = gate.url;
    setUp();
    const text = marked();
    const backup = await start({ text, rules: RULES, provider: "openrouter" });
    assert.equal(backup.status, 200);
    assert.deepEqual(
      { id: backup.body.id, state: backup.body.state, result: backup.body.result, provider: backup.body.provider, model: backup.body.model },
      { id: null, state: "done", result: "pass", provider: "openrouter", model: "fake/model" },
    );
    const { rows } = await pool.query("SELECT provider, job_id FROM checks WHERE text = $1", [text]);
    assert.deepEqual(rows, [{ provider: "openrouter", job_id: null }]);
  }
  assert.equal(modelCalls(), 3);
  // No check was made on our server for these.
  assert.equal(gate.count("POST", "/jobs"), 0);

  const bad = await start({ text: marked(), rules: RULES, provider: "claude" });
  assert.deepEqual([bad.status, bad.body.error, bad.body.provider], [400, "invalid_input", null]);
});

/* ---------- GET /web/status ---------- */

test("GET /web/status says up, busy or down, and never fails because of the gate", async () => {
  Object.assign(gate.status, { waitSeconds: 4 });
  assert.deepEqual(pick(await webStatus()), { server: "up", waitSeconds: 4 });
  Object.assign(gate.status, { busy: true, waitSeconds: 80 });
  assert.deepEqual(pick(await webStatus()), { server: "busy", waitSeconds: 80 });
  for (const broken of [
    () => (gate.status.ready = false),
    () => (gate.interrupt = [{ status: 200, raw: "<html>not json</html>" }]),
    () => (gate.interrupt = [{ status: 200, body: { ready: "yes", busy: false, waitSeconds: -1 } }]),
    () => (gate.interrupt = [{ status: 302, headers: { Location: "https://example.com/" } }]),
    () => (process.env.GATE_SECRET = WRONG_SECRET),
  ]) {
    gate.reset();
    process.env.GATE_SECRET = GATE_SECRET;
    broken();
    const answer = await webStatus();
    assert.equal(answer.status, 200);
    assert.deepEqual(pick(answer), { server: "down", waitSeconds: null });
  }
  assert.ok(logs.some((line) => line.includes("refused our secret (401)")));
});

const pick = ({ body }: { body: Body }) => ({ server: body.server, waitSeconds: body.waitSeconds });

/* ---------- POST /check ---------- */

test("POST /check waits for our own server's answer", async () => {
  gate.nextSteps = [{ state: "waiting" }, { state: "deciding", place: 0 }, EXPLAINING, DONE_FLAG];
  const answer = await apiCheck({ text: marked(), rules: RULES });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, {
    result: "flag",
    reasons: [EXPLAINED[0]!.reason],
    broken: EXPLAINED,
    provider: "own",
    model: "d3:4b + gemma4:e4b",
  });
  const id = gate.seen.find((s) => s.method === "GET")!.path.split("/")[2]!;
  assert.equal((await row(id)).status, "ok");
  assert.equal(modelCalls(), 0);
});

test("POST /check: partial is explained again once, and missing reasons are null", async () => {
  gate.nextSteps = [{ state: "deciding", place: 0 }, PARTIAL];
  gate.afterExplain = [PARTIAL];
  const missing = await apiCheck({ text: marked(), rules: RULES });
  assert.deepEqual(
    { status: missing.status, ...missing.body },
    { status: 200, result: "flag", reasons: [], broken: SLOTS, provider: "own", model: "d3:4b" },
  );
  assert.equal(gate.count("POST", "/jobs/"), 1);

  gate.reset();
  gate.nextSteps = [{ state: "waiting" }, PARTIAL];
  gate.afterExplain = [DONE_FLAG];
  const filled = await apiCheck({ text: marked(), rules: RULES });
  assert.deepEqual(filled.body.broken, EXPLAINED);
});

test("POST /check: three failed reads in a row is server_stopped; with allow_backup the check is dropped first", async () => {
  const text = marked();
  gate.nextSteps = [{ state: "waiting" }];
  const answerPromise = apiCheck({ text, rules: RULES });
  // Wait for the check to exist, then make every read fail.
  while (gate.count("POST", "/jobs") === 0) await new Promise((r) => setTimeout(r, 2));
  gate.interrupt = Array(3).fill({ status: 500, body: { error: "internal_error" } });
  const answer = await answerPromise;
  assert.deepEqual([answer.status, answer.body.error], [503, "server_stopped"]);
  assert.ok(gate.count("GET", "/jobs/") >= 3);
  assert.equal(gate.count("DELETE", "/jobs/"), 1);
  assert.equal(modelCalls(), 0);
  const { rows } = await pool.query("SELECT status FROM checks WHERE text = $1", [text]);
  assert.deepEqual(rows, [{ status: "failed" }]);

  // With allow_backup: the gate is told to drop the check before OpenRouter is asked.
  gate.reset();
  let deletesBeforeBackup = -1;
  mock.restoreAll();
  modelCalls = fakeOpenRouter(() => (deletesBeforeBackup = gate.count("DELETE", "/jobs/")));
  gate.nextSteps = [{ state: "waiting" }];
  const backupPromise = apiCheck({ text: marked(), rules: RULES, allow_backup: true });
  while (gate.count("POST", "/jobs") === 0) await new Promise((r) => setTimeout(r, 2));
  gate.interrupt = Array(3).fill({ status: 200, raw: "<html></html>" });
  const backup = await backupPromise;
  assert.deepEqual([backup.status, backup.body.provider, backup.body.result], [200, "openrouter", "pass"]);
  assert.equal(deletesBeforeBackup, 1);
  assert.equal(modelCalls(), 1);
});

test("POST /check: the gate fails the check, forgets it, or takes too long", async () => {
  gate.nextSteps = [{ state: "waiting" }, { state: "failed", place: 0, waitSeconds: 0, error: "model_error" }];
  const failed = await apiCheck({ text: marked(), rules: RULES });
  assert.deepEqual([failed.status, failed.body.error], [503, "model_error"]);

  // Forgotten after pass or flag: the answer is partial, not an error.
  gate.reset();
  gate.nextSteps = [{ state: "waiting" }, EXPLAINING];
  const promise = apiCheck({ text: marked(), rules: RULES });
  while (gate.count("GET", "/jobs/") < 2) await new Promise((r) => setTimeout(r, 2));
  gate.jobs.clear();
  const partial = await promise;
  assert.deepEqual([partial.status, partial.body.result, partial.body.broken], [200, "flag", SLOTS]);

  // Waiting longer than the total time: stopped, and the gate drops the check.
  gate.reset();
  Object.assign(apiTiming, { totalMs: 200 });
  try {
    gate.nextSteps = [{ state: "waiting" }];
    const slow = await apiCheck({ text: marked(), rules: RULES });
    assert.deepEqual([slow.status, slow.body.error], [503, "server_stopped"]);
    assert.equal(gate.count("DELETE", "/jobs/"), 1);
  } finally {
    Object.assign(apiTiming, { totalMs: 2_000 });
  }
  assert.equal(modelCalls(), 0);
});

test("POST /check: a database error while waiting drops the check on the gate", async () => {
  const realQuery = pool.query.bind(pool);
  mock.method(pool, "query", async (sql: string, params?: unknown[]) => {
    if (sql.startsWith("UPDATE checks SET status = 'ok'")) throw new Error("db down");
    return realQuery(sql, params);
  });
  gate.nextSteps = [{ state: "waiting" }, EXPLAINING];
  const failed = await apiCheck({ text: marked(), rules: RULES });
  assert.equal(failed.status, 500);
  assert.equal(gate.count("DELETE", "/jobs/"), 1);
  assert.equal(modelCalls(), 0);
});

test("POST /check: allow_backup must be a boolean", async () => {
  for (const allow_backup of ["true", 1, null]) {
    const answer = await apiCheck({ text: marked(), rules: RULES, allow_backup });
    assert.deepEqual([answer.status, answer.body.error], [400, "invalid_input"]);
  }
  assert.equal(gate.seen.length, 0);
});

/* ---------- 14. the caller goes away ---------- */

test("an API caller who closes the connection: the gate is told to drop the check", async () => {
  gate.nextSteps = [{ state: "waiting" }];
  const text = marked();
  const req = httpRequest(`${baseUrl}/check`, { method: "POST", headers: { "Content-Type": "application/json", ...apiKey.headers } });
  req.on("error", () => {});
  req.end(JSON.stringify({ text, rules: RULES }));
  while (gate.count("GET", "/jobs/") < 2) await new Promise((r) => setTimeout(r, 2));
  req.destroy();
  for (let i = 0; i < 200 && gate.count("DELETE", "/jobs/") === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(gate.count("DELETE", "/jobs/"), 1);
  // The row is set to left right after the gate is told.
  for (let i = 0; i < 100; i++) {
    const { rows } = await pool.query("SELECT status FROM checks WHERE text = $1", [text]);
    if (rows[0]?.status === "left") break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const { rows } = await pool.query("SELECT status FROM checks WHERE text = $1", [text]);
  assert.deepEqual(rows, [{ status: "left" }]);
  assert.equal(modelCalls(), 0);
});

/* ---------- 11. nothing leaks ---------- */

test("on Vercel, a check from a visitor whose address must not be stored", async () => {
  process.env.VERCEL = "1";
  const made = await start({ text: marked(), rules: RULES }, { "X-Forwarded-For": VISITOR_IP });
  assert.equal(made.status, 202);
});

test("the secret, the gate's address, the visitor's address and the texts are in no answer, log line or row", async () => {
  const gateAddress = new URL(gate.url).host;
  const secrets = [GATE_SECRET, WRONG_SECRET, gateAddress, gate.url, VISITOR_IP];
  for (const text of answers) for (const secret of secrets) assert.ok(!text.includes(secret), `answer has ${secret}`);
  for (const line of logs) {
    for (const secret of [...secrets, MARKER]) assert.ok(!line.includes(secret), `log line has ${secret}: ${line}`);
  }
  const { rows } = await pool.query("SELECT row_to_json(checks)::text AS row FROM checks WHERE text LIKE $1", [`${MARKER}%`]);
  const { rows: buckets } = await pool.query("SELECT row_to_json(speed_limits)::text AS row FROM speed_limits");
  assert.ok(rows.length > 10 && buckets.length > 0);
  for (const { row } of [...rows, ...buckets]) {
    for (const secret of secrets) assert.ok(!row.includes(secret), `row has ${secret}`);
  }
});
