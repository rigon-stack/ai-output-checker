// The speed limit: 5 starts a minute per visitor (web) or per person (POST /check), counted in one SQL statement.
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { app } from "../src/app.js";
import { pool } from "../src/db.js";
import { speedLimit } from "../src/limits.js";
import { visitorAddress } from "../src/speed.js";
import { FakeGate, GATE_SECRET } from "./fake-gate.js";
import { createTestKey, removeTestKeys } from "./helpers.js";

let server: Server;
let baseUrl: string;
let gate: FakeGate;
const realFetch = globalThis.fetch;
const MARKER = "speed-limit-test-";

before(async () => {
  gate = await new FakeGate().start();
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

let openRouterCalls = 0;
beforeEach(async () => {
  assert.equal(speedLimit.perMinute, 5);
  gate.reset();
  process.env.GATE_URL = gate.url;
  process.env.GATE_SECRET = GATE_SECRET;
  delete process.env.VERCEL;
  openRouterCalls = 0;
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).startsWith("https://openrouter.ai/")) return realFetch(input, init);
    openRouterCalls++;
    throw new Error("OpenRouter must not be called here");
  });
  mock.method(console, "warn", () => {});
  await pool.query("DELETE FROM speed_limits");
  // Fixed windows: requests sent together right at the end of a minute could land in two of them.
  const second = new Date().getUTCSeconds();
  if (second >= 57) await new Promise((r) => setTimeout(r, (61 - second) * 1000));
});

afterEach(() => mock.restoreAll());

after(async () => {
  await pool.query("DELETE FROM checks WHERE text LIKE $1", [`${MARKER}%`]);
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  await gate.stop();
  await removeTestKeys();
  await pool.end();
});

const body = () => ({ text: `${MARKER}${randomUUID()} Lose 10 kg`, rules: ["no kg"] });

async function startWeb(headers: Record<string, string> = {}, payload: unknown = body()) {
  const res = await realFetch(`${baseUrl}/web/checks`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });
  return { status: res.status, retryAfter: res.headers.get("retry-after"), body: (await res.json()) as Record<string, any> };
}

function tally(answers: { status: number }[]): Record<number, number> {
  const counts: Record<number, number> = {};
  for (const { status } of answers) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
}

test("20 starts at the same moment from one visitor: exactly 5 get through; another visitor isn't affected", async () => {
  process.env.VERCEL = "1";
  const one = { "X-Forwarded-For": "198.51.100.7" };
  const answers = await Promise.all(Array.from({ length: 20 }, () => startWeb(one)));
  assert.deepEqual(tally(answers), { 202: 5, 429: 15 });
  for (const answer of answers.filter((a) => a.status === 429)) {
    assert.equal(answer.body.error, "too_many_checks");
    assert.equal(answer.body.provider, "own");
    const seconds = answer.body.retryAfterSeconds;
    assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 60);
    assert.equal(answer.retryAfter, String(seconds));
  }
  // Only the 5 reached the gate.
  assert.equal(gate.count("POST", "/jobs"), 5);

  const other = await startWeb({ "X-Forwarded-For": "198.51.100.8" });
  assert.equal(other.status, 202);
  // The same /64 is the same visitor.
  const v6 = await Promise.all(
    ["2001:db8:aa:1::1", "2001:db8:aa:1::2", "2001:db8:aa:1:ffff::9", "2001:db8:aa:1:1:2:3:4", "2001:db8:aa:1::5", "2001:db8:aa:1::6"].map(
      (ip) => startWeb({ "X-Forwarded-For": ip }),
    ),
  );
  assert.deepEqual(tally(v6), { 202: 5, 429: 1 });
});

test("outside Vercel a faked address header is ignored: the socket is the visitor", async () => {
  const answers = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      startWeb({ "X-Forwarded-For": `203.0.113.${i}`, "X-Real-IP": `203.0.113.${i}`, "X-Vercel-Forwarded-For": `203.0.113.${i}` }),
    ),
  );
  assert.deepEqual(tally(answers), { 202: 5, 429: 15 });
});

test("only starting counts: bad input, reading, explaining again and leaving don't; busy and down do", async () => {
  // Rejected input never counts.
  for (let i = 0; i < 6; i++) assert.equal((await startWeb({}, { text: "", rules: ["r"] })).status, 400);
  const first = await startWeb();
  assert.equal(first.status, 202);
  const id = first.body.id;
  for (let i = 0; i < 10; i++) {
    assert.equal((await realFetch(`${baseUrl}/web/checks/${id}`)).status, 200);
    assert.equal((await realFetch(`${baseUrl}/web/checks/${id}/explain`, { method: "POST" })).status, 409);
  }
  assert.equal((await realFetch(`${baseUrl}/web/checks/${id}`, { method: "DELETE" })).status, 200);
  // A check our server turns away has still used one.
  gate.status.ready = false;
  assert.equal((await startWeb()).status, 503);
  gate.status.busy = true;
  gate.status.ready = true;
  assert.equal((await startWeb()).status, 503);
  gate.status.busy = false;
  assert.equal((await startWeb()).status, 202);
  assert.equal((await startWeb()).status, 202);
  assert.equal((await startWeb()).status, 429);
  // And so does the backup, which must not even be asked once over the limit.
  const backup = await startWeb({}, { ...body(), provider: "openrouter" });
  assert.equal(backup.status, 429);
  assert.equal(openRouterCalls, 0);
});

test("POST /check: per person, whatever key they use", async () => {
  const anna = await createTestKey();
  const ben = await createTestKey();
  const post = (headers: Record<string, string>) =>
    realFetch(`${baseUrl}/check`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body()) });
  // Our server is down, so every allowed request is a quick 503; the speed limit comes before it.
  gate.status.ready = false;
  const answers = await Promise.all(Array.from({ length: 20 }, () => post(anna.headers)));
  assert.deepEqual(tally(answers), { 503: 5, 429: 15 });
  const limited = answers.find((a) => a.status === 429)!;
  assert.equal(((await limited.json()) as { error: string }).error, "too_many_checks");
  assert.equal((await post(ben.headers)).status, 503);
});

test("windows older than two hours are deleted, never an hour that is still running by the next start", async () => {
  await pool.query(
    `INSERT INTO speed_limits (bucket, window_start, count) VALUES
     ('old', date_trunc('minute', now()) - interval '121 minutes', 3), ('recent', date_trunc('minute', now()) - interval '61 minutes', 2)`,
  );
  assert.equal((await startWeb()).status, 202);
  const { rows } = await pool.query("SELECT bucket FROM speed_limits WHERE bucket IN ('old', 'recent')");
  assert.deepEqual(rows, [{ bucket: "recent" }]);
});

test("the visitor's address: IPv4, IPv4 through IPv6, the /64 of IPv6, and nonsense", () => {
  assert.equal(visitorAddress("192.0.2.1"), "192.0.2.1");
  assert.equal(visitorAddress("::ffff:192.0.2.1"), "192.0.2.1");
  assert.equal(visitorAddress("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2");
  assert.equal(visitorAddress("2001:0DB8:0001:0002::1"), "2001:db8:1:2");
  assert.equal(visitorAddress("2001:db8::1"), "2001:db8:0:0");
  assert.equal(visitorAddress("::1"), "0:0:0:0");
  assert.equal(visitorAddress("fe80::1%en0"), "fe80:0:0:0");
  for (const bad of [undefined, "", "unknown", "1.2.3", "300.1.1.1", "2001:db8:::1", "<script>"]) {
    assert.equal(visitorAddress(bad), null, String(bad));
  }
});
