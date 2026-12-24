// Feedback and the daily cleanup, in a schema of their own. Resend is always faked.
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { FakeGate, GATE_SECRET } from "./fake-gate.js";
import { useOwnSchema } from "./own-schema.js";

const schema = await useOwnSchema();
const { app } = await import("../src/app.js");
const { cleanupSettings } = await import("../src/cleanup.js");
const { pool } = await import("../src/db.js");
const { noticeTiming } = await import("../src/notices.js");
noticeTiming.timeoutMs = 150;

const realFetch = globalThis.fetch;
const realQuery = pool.query.bind(pool);
const realConsole = { log: console.log, warn: console.warn, error: console.error };
const CRON_SECRET = "a-cron-secret-of-32-characters-xx";
const RESEND_KEY = "re_fake_key_that_must_not_leak";
const FEEDBACK_TO = "me@example.com";
let server: Server;
let baseUrl: string;
let gate: FakeGate;
let logs: string[] = [];
const allLogs: string[] = [];
type Mail = { from: string; to: string[]; subject: string; text: string };
let mails: Mail[] = [];
let resend: "ok" | "refuse" | "hang" | "network" = "ok";

before(async () => {
  gate = await new FakeGate().start();
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const name of ["log", "warn", "error"] as const) {
    console[name] = (...args: unknown[]) => {
      const line = args.map((a) => (typeof a === "string" ? a : inspect(a, { depth: 10 }))).join(" ");
      logs.push(line);
      allLogs.push(line);
    };
  }
});

beforeEach(async () => {
  Object.assign(process.env, { CRON_SECRET, RESEND_API_KEY: RESEND_KEY, FEEDBACK_TO, GATE_URL: gate.url, GATE_SECRET, VERCEL: "1" });
  Object.assign(cleanupSettings, { batch: 1_000, budgetMs: 200_000, noticeBytes: Number.MAX_SAFE_INTEGER });
  gate.reset();
  logs = [];
  mails = [];
  resend = "ok";
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
    assert.equal(url, "https://api.resend.com/emails");
    assert.equal((init!.headers as Record<string, string>).Authorization, `Bearer ${RESEND_KEY}`);
    mails.push(JSON.parse(String(init!.body)));
    if (resend === "network") throw new TypeError("fetch failed");
    if (resend === "hang") return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
    return new Response(resend === "ok" ? '{"id":"1"}' : `{"message":"only to ${FEEDBACK_TO}"}`, { status: resend === "ok" ? 200 : 403 });
  });
  await realQuery("TRUNCATE feedback, speed_limits, checks, quarantine");
  // Fixed windows: requests sent together right at the end of a minute or an hour could land in two of them.
  const second = new Date().getUTCSeconds();
  if (second >= 57) await new Promise((r) => setTimeout(r, (61 - second) * 1000));
});
afterEach(() => mock.restoreAll());

after(async () => {
  Object.assign(console, realConsole);
  await new Promise((r) => server.close(r));
  await gate.stop();
  await pool.end();
  await schema.drop();
});

type Body = Record<string, any>;
async function send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await realFetch(baseUrl + path, {
    method,
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.1", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as Body };
}
const feedback = (body: unknown, ip = "198.51.100.1") => send("POST", "/web/feedback", body, { "X-Forwarded-For": ip });
const cron = (authorization = `Bearer ${CRON_SECRET}`) => send("GET", "/cron/cleanup", undefined, authorization ? { Authorization: authorization } : {});
const rowsOf = async (sql: string) => (await realQuery(sql)).rows as Body[];
async function eventually(check: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("never happened");
}
const notified = async () => (await rowsOf("SELECT 1 FROM feedback WHERE notified_at IS NOT NULL")).length;

/* ---------- feedback ---------- */

test("a message is saved, and the notice has only the topic", async () => {
  const answer = await feedback({ message: "  My secretmessage.\nBye  ", topic: "idea", email: "visitor@example.org" });
  assert.deepEqual([answer.status, answer.body, answer.headers.get("cache-control")], [201, { ok: true }, "no-store"]);
  assert.deepEqual(await rowsOf("SELECT topic, message, email FROM feedback"), [
    { topic: "idea", message: "My secretmessage.\nBye", email: "visitor@example.org" },
  ]);
  await eventually(async () => (await notified()) === 1);
  assert.equal(mails.length, 1);
  assert.deepEqual([mails[0]!.from, mails[0]!.to], ["onboarding@resend.dev", [FEEDBACK_TO]]);
  assert.match(mails[0]!.subject, /idea/);
  assert.ok(!/secretmessage|visitor@|198\.51/.test(JSON.stringify(mails)));
});

test("without topic and email, and with an empty email", async () => {
  assert.equal((await feedback({ message: "Hi" })).status, 201);
  assert.equal((await feedback({ message: "\u{1F600}".repeat(2000), email: "" })).status, 201);
  assert.deepEqual(await rowsOf("SELECT topic, email FROM feedback"), Array(2).fill({ topic: null, email: null }));
});

test("bad input: 400 or 413, names the field, saves and counts nothing", async () => {
  const bad: [unknown, number, RegExp][] = [
    [{}, 400, /message/],
    [[], 400, /body/],
    ["{", 400, /body/],
    [{ message: 5 }, 400, /message/],
    [{ message: " \n " }, 400, /message/],
    [{ message: "a\u0000b" }, 400, /message/],
    [{ message: "a\ud800b" }, 400, /message/],
    [{ message: "x".repeat(2001) }, 413, /message/],
    [{ message: "x".repeat(110_000) }, 413, /body/],
    [{ message: "a", topic: "spam" }, 400, /topic/],
    [{ message: "a", topic: null }, 400, /topic/],
    [{ message: "a", topic: ["idea"] }, 400, /topic/],
    [{ message: "a", email: 5 }, 400, /email/],
    [{ message: "a", email: "a@b.c\n" }, 400, /email/],
    [{ message: "a", email: "a@b.c\r\nBcc: x@y.z" }, 400, /email/],
    [{ message: "a", email: "a b@c.d" }, 400, /email/],
    [{ message: "a", email: "a@b" }, 400, /email/],
    [{ message: "a", email: "a@b@c.d" }, 400, /email/],
    [{ message: "a", email: "a\u0000@b.c" }, 400, /email/],
    [{ message: "a", email: `${"a".repeat(251)}@b.c` }, 413, /email/],
  ];
  for (const [body, status, field] of bad) {
    const answer = await feedback(body);
    assert.equal(answer.status, status, JSON.stringify(body).slice(0, 80));
    assert.match(answer.body.message, field);
  }
  assert.equal((await rowsOf("SELECT 1 FROM feedback UNION ALL SELECT 1 FROM speed_limits")).length, 0);
  assert.equal(mails.length, 0);
});

test("10 at the same moment from one visitor: exactly 3 get through; another visitor isn't affected", async () => {
  const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => feedback({ message: `m${i}` })));
  assert.equal(answers.filter((a) => a.status === 201).length, 3);
  const refused = answers.filter((a) => a.status === 429);
  assert.equal(refused.length, 7);
  for (const { body, headers } of refused) {
    assert.equal(body.error, "too_many_messages");
    const seconds = Number(headers.get("retry-after"));
    assert.ok(seconds >= 1 && seconds <= 3600);
  }
  assert.equal((await rowsOf("SELECT 1 FROM feedback")).length, 3);
  assert.equal((await feedback({ message: "hi" }, "198.51.100.2")).status, 201);
});

test("messages and checks don't count against each other, and starting checks keeps the running hour", async () => {
  const check = () => send("POST", "/web/checks", { text: "a", rules: ["b"] });
  for (let i = 0; i < 3; i++) assert.equal((await feedback({ message: "m" })).status, 201);
  for (let i = 0; i < 5; i++) assert.equal((await check()).status, 202);
  assert.equal((await check()).status, 429);
  assert.equal((await feedback({ message: "m" })).status, 429);
  // An hour window at its very end is 60 minutes old. Neither a new check nor the cleanup may delete it.
  await realQuery("UPDATE speed_limits SET window_start = now() - interval '60 minutes' WHERE count = 3");
  await send("POST", "/web/checks", { text: "a", rules: ["b"] }, { "X-Forwarded-For": "198.51.100.3" });
  await cron();
  assert.equal((await rowsOf("SELECT 1 FROM speed_limits WHERE count = 3")).length, 1);
});

test("200 messages a day for everybody together, also at the same moment; the visitor's own hour isn't used up", async () => {
  await realQuery("INSERT INTO feedback (message, notified_at) SELECT 'x', now() FROM generate_series(1, 198)");
  const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => feedback({ message: "m" }, `203.0.113.${i}`)));
  assert.equal(answers.filter((a) => a.status === 201).length, 2);
  const refused = answers.find((a) => a.status === 429)!;
  assert.equal(refused.body.error, "too_many_messages");
  assert.ok(Number(refused.headers.get("retry-after")) <= 86_400);
  assert.equal((await rowsOf("SELECT 1 FROM feedback")).length, 200);
  assert.equal((await rowsOf("SELECT 1 FROM speed_limits")).length, 2);
});

test("the notice is refused, hangs, can't be sent or has no key: the message is still saved, and the answer doesn't wait", async () => {
  noticeTiming.timeoutMs = 1_000;
  resend = "hang";
  const started = Date.now();
  assert.equal((await feedback({ message: "m" }, "192.0.2.1")).status, 201);
  assert.ok(Date.now() - started < 900);
  noticeTiming.timeoutMs = 150;
  await eventually(async () => logs.some((line) => line.includes("timeout")));
  for (const [i, how] of (["refuse", "network"] as const).entries()) {
    resend = how;
    assert.equal((await feedback({ message: "m" }, `192.0.2.${i + 2}`)).status, 201);
  }
  resend = "ok";
  mails = [];
  for (const name of ["RESEND_API_KEY", "FEEDBACK_TO"]) {
    delete process.env[name];
    assert.equal((await feedback({ message: "m" }, "192.0.2.9")).status, 201);
  }
  await eventually(async () => logs.some((line) => line.includes("No notices are sent")));
  assert.equal(mails.length, 0);
  assert.equal(logs.filter((line) => line.includes("No notices are sent")).length, 1);
  assert.equal((await rowsOf("SELECT 1 FROM feedback")).length, 5);
  assert.equal(await notified(), 0);
});

test("saving fails: 500, nothing is sent or counted, and the log has only the message and the code", async () => {
  await realQuery("ALTER TABLE feedback ADD CONSTRAINT no_way CHECK (message <> 'secretmessage')");
  try {
    const answer = await feedback({ message: "secretmessage", email: "visitor@example.org" });
    assert.deepEqual([answer.status, answer.body.error], [500, "Internal server error"]);
  } finally {
    await realQuery("ALTER TABLE feedback DROP CONSTRAINT no_way");
  }
  assert.equal(mails.length, 0);
  assert.equal((await rowsOf("SELECT 1 FROM speed_limits")).length, 0);
  assert.ok(logs.some((line) => line.includes("23514")));
});

test("after 20 messages in a day there are no more single notices; the cleanup sends one for the rest", async () => {
  await realQuery("INSERT INTO feedback (message, notified_at) SELECT 'x', now() FROM generate_series(1, 19)");
  await feedback({ message: "20th" }, "192.0.2.1");
  await eventually(async () => mails.length === 1);
  await feedback({ message: "21st" }, "192.0.2.2");
  await feedback({ message: "22nd" }, "192.0.2.3");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(mails.length, 1);
  // Messages of the last minute may have a notice on the way, so they wait for the next run.
  assert.equal((await cron()).body.waiting, 0);
  await realQuery("UPDATE feedback SET created_at = created_at - interval '2 minutes'");
  assert.deepEqual([(await cron()).body.waiting, mails.length], [2, 2]);
  assert.match(mails[1]!.text, /^2 messages are waiting/);
  assert.equal((await cron()).body.waiting, 0);
  assert.equal(mails.length, 2);
});

/* ---------- cleanup ---------- */

async function oldRows() {
  await realQuery(`
    INSERT INTO checks (text, rules, created_at) SELECT d || 'days', '[]', now() - make_interval(days => d) FROM unnest(ARRAY[1, 89, 91, 400]) d;
    INSERT INTO checks (text, text_saved, rules, created_at) VALUES (NULL, false, '[]', now() - interval '91 days');
    INSERT INTO quarantine (text, rules, raw_reply, reason, created_at) SELECT d || 'days', '[]', '', '', now() - make_interval(days => d) FROM unnest(ARRAY[89, 91]) d;
    INSERT INTO feedback (message, notified_at, created_at) SELECT d || 'days', now(), now() - make_interval(days => d) FROM unnest(ARRAY[89, 91]) d;
    INSERT INTO speed_limits VALUES ('old', now() - interval '3 hours', 1)`);
}
const left = async () => (await rowsOf("SELECT text FROM checks UNION ALL SELECT text FROM quarantine UNION ALL SELECT message FROM feedback")).map((r) => r.text);

test("cleanup: 89 days stays, 91 days goes, in all three tables, in batches; only numbers come back", async () => {
  await oldRows();
  cleanupSettings.batch = 1;
  const { status, body, headers } = await cron();
  assert.deepEqual([status, body.checks, body.quarantine, body.feedback, body.failed], [200, 3, 1, 1, 0]);
  assert.ok(Object.values(body).every((value) => typeof value === "number"));
  assert.equal(headers.get("cache-control"), "no-store");
  assert.deepEqual(await left(), ["1days", "89days", "89days", "89days"]);
  assert.equal((await rowsOf("SELECT 1 FROM speed_limits")).length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /^Cleanup: [\w ,]+$/);
  // Out of time: nothing breaks, the next run does the rest.
  await oldRows();
  cleanupSettings.budgetMs = -1;
  assert.deepEqual([(await cron()).status, (await left()).length], [200, 13]);
});

// With "crons" next to it the cleanup would run twice. The default method is POST, which this route doesn't answer.
test("vercel.json has exactly one schedule, the cleanup, with GET, and no crons", () => {
  const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.ok(!("crons" in config));
  assert.deepEqual(config.schedules, { cleanup: { schedule: "0 3 * * *", path: "/cron/cleanup", requestMethod: "GET" } });
});

test("cleanup: a wrong, missing or short secret is 401 and deletes nothing", async () => {
  await oldRows();
  const before = await left();
  for (const wrong of ["", CRON_SECRET, `Bearer ${CRON_SECRET}x`, "Bearer ", `Basic ${CRON_SECRET}`]) assert.equal((await cron(wrong)).status, 401);
  process.env.CRON_SECRET = "fifteen-chars-x";
  assert.equal((await cron("Bearer fifteen-chars-x")).status, 401);
  delete process.env.CRON_SECRET;
  for (const guess of ["Bearer ", "Bearer undefined", ""]) assert.equal((await cron(guess)).status, 401);
  assert.deepEqual(await left(), before);
  assert.ok(logs.some((l) => l.includes("shorter than 16")) && logs.some((l) => l.includes("CRON_SECRET is not set")));
});

test("cleanup: one table failing doesn't stop the others, but the answer is 500", async () => {
  let broken = "";
  mock.method(pool, "query", (async (sql: string, params?: unknown[]) => {
    if (sql.startsWith(`DELETE FROM ${broken}`)) throw Object.assign(new Error("broken"), { code: "XX000", detail: "89days" });
    return realQuery(sql, params);
  }) as typeof pool.query);
  for (broken of ["feedback", "quarantine", "checks"]) {
    await realQuery("TRUNCATE feedback, speed_limits, checks, quarantine");
    await oldRows();
    const { status, body } = await cron();
    assert.deepEqual([status, body.failed, body[broken]], [500, 1, 0]);
    for (const other of ["feedback", "quarantine", "checks"]) if (other !== broken) assert.ok(body[other] > 0, other);
  }
  assert.ok(logs.some((l) => l.includes("broken (XX000)")) && !logs.join().includes("89days"));
});

test("cleanup twice at the same moment, or twice in a row, never sends the same notice twice", async () => {
  await realQuery("INSERT INTO feedback (message, created_at) SELECT 'x', now() - interval '1 hour' FROM generate_series(1, 4)");
  cleanupSettings.noticeBytes = 1;
  const runs = await Promise.all([cron(), cron(), cron()]);
  assert.deepEqual(runs.map((run) => run.status), [200, 200, 200], logs.join("\n"));
  await cron();
  assert.deepEqual(mails.map((m) => m.subject).sort(), ["Feedback: 4 messages are waiting", "The database is getting full"]);
  assert.equal(await notified(), 4);
});

test("cleanup: a notice that can't be sent stays waiting for the next run", async () => {
  await realQuery("INSERT INTO feedback (message, created_at) VALUES ('x', now() - interval '1 hour')");
  resend = "refuse";
  assert.deepEqual([(await cron()).body.notices, await notified()], [0, 0]);
  resend = "ok";
  assert.deepEqual([(await cron()).body.notices, await notified()], [1, 1]);
  assert.match(mails[1]!.text, /^1 message is waiting/);
});

test("no message, email, key or secret was logged by any test above", () => {
  const all = allLogs.join("\n");
  for (const secret of ["secretmessage", "visitor@example.org", RESEND_KEY, CRON_SECRET, FEEDBACK_TO, "198.51.100"]) {
    assert.ok(!all.includes(secret), secret);
  }
});
