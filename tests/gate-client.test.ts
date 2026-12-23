// src/gate.ts: the settings, and everything the gate could send that it shouldn't.
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { app } from "../src/app.js";
import { pool } from "../src/db.js";
import { createCheck, readCheck, readGateCheck, serverStatus } from "../src/gate.js";
import { FakeGate, GATE_SECRET, MODELS, view, type Raw } from "./fake-gate.js";

let gate: FakeGate;
let elsewhere: Server;
let elsewhereUrl: string;
let elsewhereHits = 0;
let appServer: Server;
let baseUrl: string;
const realFetch = globalThis.fetch;
const MARKER = "gate-client-test-";
const TEXT = "Lose 10 kg now";
const RULES = ["no kg", "no Wegovy"];
let errors: string[];

before(async () => {
  gate = await new FakeGate().start();
  // Where a redirect would lead; it must never be reached.
  elsewhere = createServer((req, res) => {
    elsewhereHits++;
    res.end("{}");
  });
  await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
  elsewhereUrl = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;
  appServer = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
});

beforeEach(() => {
  gate.reset();
  process.env.GATE_URL = gate.url;
  process.env.GATE_SECRET = GATE_SECRET;
  errors = [];
  for (const name of ["error", "warn"] as const) mock.method(console, name, (...args: unknown[]) => void errors.push(args.join(" ")));
});

afterEach(() => mock.restoreAll());

after(async () => {
  await pool.query("DELETE FROM checks WHERE text LIKE $1", [`${MARKER}%`]);
  await gate.stop();
  await new Promise<void>((resolve) => elsewhere.close(() => resolve()));
  await new Promise<void>((resolve, reject) => appServer.close((err) => (err ? reject(err) : resolve())));
  await pool.end();
});

const id = randomUUID();
const read = (fields: Record<string, unknown>) => readGateCheck(view(id, fields), TEXT, RULES, id);

/* ---------- 10. the gate sends nonsense ---------- */

test("a check that fits is rebuilt as our own object, with words from the text and clean reasons", () => {
  const check = read({
    state: "done",
    result: "flag",
    broken: [1, 0],
    details: [
      { rule: 0, words: "10  KG", reason: ` ${"x".repeat(400)} ` },
      { rule: 1, words: "Wegovy", reason: "Names a drug." },
    ],
    extra: "<script>",
  });
  assert.ok(check);
  assert.deepEqual(check.details, [
    { rule: 1, reason: "Names a drug.", words: null },
    { rule: 0, reason: `${"x".repeat(299)}…`, words: "10 kg" },
  ]);
  assert.ok(!("extra" in check));
  assert.deepEqual(check.models, MODELS);
});

test("wrong types, rules that don't exist, and states that don't fit are all gate errors", () => {
  const nonsense: Record<string, unknown>[] = [
    { state: "thinking" },
    { place: -1 },
    { place: 1.5 },
    { waitSeconds: "3" },
    { id: "not-a-uuid" },
    { id: randomUUID() },
    { models: { decider: "d3", explainer: 5 } },
    { models: { decider: "<b>x</b>", explainer: "gemma" } },
    { models: null },
    { state: "explaining", result: "flag", broken: [2] },
    { state: "explaining", result: "flag", broken: [0, 0] },
    { state: "explaining", result: "flag", broken: [-1] },
    { state: "explaining", result: "flag", broken: ["0"] },
    { state: "explaining", result: "flag", broken: [] },
    { state: "explaining", result: "pass", broken: [] },
    { state: "explaining", result: "flag", broken: "0" },
    { state: "done", result: "pass", broken: [0] },
    { state: "done", result: "flag", broken: [0] },
    { state: "done", result: "flag", broken: [0], details: [{ rule: 1, words: null, reason: "x" }] },
    { state: "done", result: "flag", broken: [0], details: [{ rule: 0, words: 5, reason: "x" }] },
    { state: "done", result: "flag", broken: [0], details: [{ rule: 0, words: null, reason: " " }] },
    { state: "done", result: "flag", broken: [0], details: [{ rule: 0, words: null, reason: "x" }, { rule: 0, words: null, reason: "y" }] },
    { state: "done", result: "maybe", broken: [] },
    { state: "waiting", result: "pass", broken: [] },
    { state: "failed" },
    { state: "failed", error: "on_fire" },
    { state: "deciding", error: "model_error" },
    { state: "explaining", result: "flag", broken: [0], details: [{ rule: 0, words: null, reason: "early" }] },
  ];
  for (const fields of nonsense) assert.equal(read(fields), null, JSON.stringify(fields));
  for (const value of [null, [], "done", 5]) assert.equal(readGateCheck(value, TEXT, RULES), null);
  // Logged without the gate's answer, which could quote the text.
  assert.ok(errors.length >= nonsense.length && errors.every((line) => !line.includes("kg") && !line.includes("<b>")));
});

test("words that aren't in the text become null", () => {
  const check = read({ state: "done", result: "flag", broken: [0], details: [{ rule: 0, words: "20 pounds", reason: "x" }] });
  assert.equal(check?.details?.[0]?.words, null);
});

test("HTML, a redirect, a huge answer or a wrong secret: down or unreachable, never followed", async () => {
  const cases: Raw[] = [
    { status: 200, raw: "<html><body>Funnel error</body></html>", headers: { "Content-Type": "text/html" } },
    { status: 302, headers: { Location: `${elsewhereUrl}/status` } },
    { status: 307, headers: { Location: `${elsewhereUrl}/jobs` } },
    { status: 200, raw: JSON.stringify({ padding: "x".repeat(70_000) }) },
  ];
  for (const answer of cases) {
    gate.interrupt = [answer, answer, answer];
    assert.deepEqual(await serverStatus(), { kind: "down" });
    assert.deepEqual(await createCheck(TEXT, RULES, "visitor1"), { kind: "down" });
    assert.deepEqual(await readCheck(id, TEXT, RULES), { kind: "unreachable" });
  }
  assert.equal(elsewhereHits, 0);

  process.env.GATE_SECRET = "not-the-gate-secret-at-all-0000000000";
  assert.deepEqual(await serverStatus(), { kind: "down" });
  assert.ok(errors.some((line) => line.includes("refused our secret (401)")));
});

test("a new check that the gate describes wrongly is dropped on the gate and counts as down", async () => {
  gate.nextSteps = [{ state: "explaining", result: "flag", broken: [7] }];
  assert.deepEqual(await createCheck(TEXT, RULES, "visitor1"), { kind: "down" });
  assert.equal(gate.count("DELETE", "/jobs/"), 1);
  gate.reset();
  gate.createAnswer = { status: 503, body: { error: "busy", waitSeconds: "soon" } };
  assert.deepEqual(await createCheck(TEXT, RULES, "visitor1"), { kind: "down" });
  gate.createAnswer = { status: 503, body: { error: "busy", waitSeconds: 75 } };
  assert.deepEqual(await createCheck(TEXT, RULES, "visitor1"), { kind: "busy", waitSeconds: 75 });
});

/* ---------- 12. missing or bad settings ---------- */

test("missing or bad GATE_URL or GATE_SECRET: down, without a request, logged once without the value", async () => {
  let requests = 0;
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    requests++;
    return realFetch(input, init);
  });
  const bad: [string | undefined, string | undefined][] = [
    [undefined, GATE_SECRET],
    ["", GATE_SECRET],
    [gate.url, undefined],
    [gate.url, "  "],
    ["not a url", GATE_SECRET],
    ["http://gate.example.ts.net", GATE_SECRET],
    ["ftp://gate.example.ts.net", GATE_SECRET],
    ["https://someone:password@gate.example.ts.net", GATE_SECRET],
  ];
  for (const [url, secret] of bad) {
    if (url === undefined) delete process.env.GATE_URL;
    else process.env.GATE_URL = url;
    if (secret === undefined) delete process.env.GATE_SECRET;
    else process.env.GATE_SECRET = secret;
    for (let i = 0; i < 3; i++) assert.deepEqual(await serverStatus(), { kind: "down" }, String(url));
  }
  assert.equal(requests, 0);
  // One line per kind of problem, however often it is asked.
  assert.equal(errors.length, new Set(errors).size);
  assert.ok(errors.length >= 4);
  for (const line of errors) {
    assert.ok(!line.includes("example") && !line.includes("password") && !line.includes(GATE_SECRET), line);
  }
});

test("without GATE_URL the app runs: status says down and /web/check works as before", async () => {
  delete process.env.GATE_URL;
  let modelCalls = 0;
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).startsWith("https://openrouter.ai/")) return realFetch(input, init);
    modelCalls++;
    const content = '{"result": "pass", "broken": []}';
    return new Response(JSON.stringify({ model: "fake/model", choices: [{ message: { content } }] }));
  });
  process.env.DAILY_CHECK_LIMIT = "1000000";
  const { rows } = await pool.query<{ daily_limit: number }>("SELECT daily_limit FROM api_keys WHERE name = 'website'");
  await pool.query("UPDATE api_keys SET daily_limit = 1000000 WHERE name = 'website' AND key_hash = 'website:no-key'");
  try {
    const status = (await (await realFetch(`${baseUrl}/web/status`)).json()) as Record<string, unknown>;
    assert.equal(status.server, "down");
    const res = await realFetch(`${baseUrl}/web/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: `${MARKER}${randomUUID()}`, rules: ["be nice"] }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    // The old route keeps its old shape.
    assert.deepEqual(Object.keys(body).sort(), ["broken", "checksLeft", "limit", "reasons", "resetsAt", "result"]);
    assert.equal(modelCalls, 1);
  } finally {
    await pool.query("UPDATE api_keys SET daily_limit = $1 WHERE name = 'website' AND key_hash = 'website:no-key'", [rows[0]!.daily_limit]);
  }
});
