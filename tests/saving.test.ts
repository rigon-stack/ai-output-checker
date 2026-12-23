// "Don't save my text": a word that is only in the text goes through every way a check can go, and must then be in no
// column of any table and in no log line, while the visitor still gets it. And without the box all is saved, as before.
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import pg from "pg";
import { FakeGate, GATE_SECRET, type View } from "./fake-gate.js";
import { everything, useOwnSchema } from "./own-schema.js";

const schema = await useOwnSchema();
const { app } = await import("../src/app.js");
const { pool } = await import("../src/db.js");
const { createKey } = await import("../src/keys.js");
const { speedLimit } = await import("../src/limits.js");
const { apiTiming } = await import("../src/own-checks.js");
speedLimit.perMinute = 1_000_000;
Object.assign(apiTiming, { pollMs: 5, totalMs: 1_000 });
process.env.DAILY_CHECK_LIMIT = "1000000";

let server: Server;
let baseUrl: string;
let gate: FakeGate;
let key: string;
const realFetch = globalThis.fetch;
const realQuery = pool.query.bind(pool);
const realConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };
let logs: string[] = [];

before(async () => {
  gate = await new FakeGate().start();
  // Printed like the real console prints it: every field of an error, pg's detail included.
  for (const name of ["log", "info", "warn", "error"] as const) {
    console[name] = (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === "string" ? a : inspect(a, { depth: 10 }))).join(" "));
  }
  key = await createKey("saving-test", 1_000_000);
  await pool.query("UPDATE api_keys SET daily_limit = 1000000");
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  gate.reset();
  logs = [];
  process.env.GATE_URL = gate.url;
  process.env.GATE_SECRET = GATE_SECRET;
  openRouter();
});
afterEach(() => mock.restoreAll());

after(async () => {
  Object.assign(console, realConsole);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await gate.stop();
  await pool.end();
  await schema.drop();
});

type Reply = string | { status: number; body: string } | Error;
// OpenRouter answers these in order, the last one for ever. A string is the model's reply.
function openRouter(...replies: Reply[]) {
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).startsWith("https://openrouter.ai/")) {
      assert.ok(String(input).startsWith("http://127.0.0.1:"), `a test reached ${String(input)}`);
      return realFetch(input, init);
    }
    const reply = replies.length > 1 ? replies.shift()! : replies[0];
    assert.ok(reply !== undefined, "OpenRouter must not be called here");
    if (reply instanceof Error) throw reply;
    if (typeof reply === "object") return new Response(reply.body, { status: reply.status });
    return new Response(JSON.stringify({ model: "fake/model", choices: [{ message: { content: reply } }] }));
  });
}

type Body = Record<string, any>;
async function call(method: string, path: string, body?: unknown) {
  const res = await realFetch(baseUrl + path, {
    method,
    headers: { "Content-Type": "application/json", ...(path === "/check" ? { Authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Body };
}

// Lets the first matching query fail like Postgres does, with the row's values in the error.
function failQuery(start: string, secret: string) {
  const fail = () => {
    const err = new pg.DatabaseError('new row for relation "checks" violates check constraint', 100, "error");
    return Object.assign(err, { code: "23514", detail: `Failing row contains (${secret}).`, where: secret });
  };
  mock.method(pool, "query", (async (sql: string, params?: unknown[]) => {
    if (typeof sql === "string" && sql.trimStart().startsWith(start)) throw fail();
    return realQuery(sql, params);
  }) as typeof pool.query);
}

const RULES = ["no promises", "be polite"];
const FLAG: View = { place: 0, waitSeconds: 0, result: "flag", broken: [0] };
const EXPLAINING: View = { ...FLAG, state: "explaining" };
const PARTIAL: View = { ...FLAG, state: "partial", error: "model_error" };
const PASS: View = { state: "done", place: 0, waitSeconds: 0, result: "pass", broken: [] };
const done = (word: string): View => ({ ...FLAG, state: "done", details: [{ rule: 0, words: word, reason: `It says ${word}.` }] });
const orFlag = (word: string) => JSON.stringify({ result: "flag", broken: [{ rule: 1, reason: `It says ${word}.`, words: word }] });
const orPass = '{"result":"pass","broken":[]}';
const explained = (word: string) => [{ rule: 0, reason: `It says ${word}.`, words: word }];
const DOWN = { status: 503, body: { error: "not_ready" } };

type Way = { name: string; run: (word: string, input: Body) => Promise<void>; rows?: number };
const web = (input: Body) => call("POST", "/web/checks", input);
const readIt = (id: string) => call("GET", `/web/checks/${id}`);
const api = (input: Body) => call("POST", "/check", input);

// Every way a check can go. Each asserts what the visitor sees, which is the same with and without the box.
const WAYS: Way[] = [
  {
    name: "own server, pass",
    run: async (word, input) => {
      const { body } = await web(input);
      gate.set(body.id, PASS);
      assert.equal((await readIt(body.id)).body.result, "pass");
    },
  },
  {
    name: "own server, flag, read twice",
    run: async (word, input) => {
      const { body } = await web(input);
      gate.set(body.id, EXPLAINING, done(word));
      assert.equal((await readIt(body.id)).body.state, "explaining");
      for (let i = 0; i < 2; i++) {
        const read = await readIt(body.id);
        assert.equal(read.body.state, "done");
        assert.deepEqual(read.body.broken, explained(word));
        assert.deepEqual(read.body.reasons, [`It says ${word}.`]);
      }
    },
  },
  {
    name: "own server, partial, explain refused once, then explained again",
    run: async (word, input) => {
      const { body } = await web(input);
      gate.set(body.id, PARTIAL);
      assert.equal((await readIt(body.id)).body.state, "partial");
      gate.explainAnswer = { status: 429, body: { error: "too_many_open" } };
      const refused = await call("POST", `/web/checks/${body.id}/explain`);
      assert.deepEqual([refused.status, refused.body.error, typeof refused.body.message], [429, "too_many_open", "string"]);
      assert.equal((await readIt(body.id)).body.state, "partial");
      gate.explainAnswer = null;
      gate.afterExplain = [done(word)];
      assert.equal((await call("POST", `/web/checks/${body.id}/explain`)).status, 202);
      await readIt(body.id);
      assert.deepEqual((await readIt(body.id)).body.broken, explained(word));
    },
  },
  {
    name: "own server, failed",
    run: async (word, input) => {
      const { body } = await web(input);
      gate.set(body.id, { state: "failed", place: 0, waitSeconds: 0, error: "model_error" });
      assert.equal((await readIt(body.id)).body.error, "model_error");
    },
  },
  {
    name: "own server, the visitor leaves",
    run: async (word, input) => {
      const { body } = await web(input);
      assert.equal((await call("DELETE", `/web/checks/${body.id}`)).status, 200);
      assert.equal((await readIt(body.id)).body.error, "left");
    },
  },
  {
    name: "own server, gone before and after pass or flag",
    rows: 2,
    run: async (word, input) => {
      const early = await web(input);
      gate.forget(early.body.id);
      assert.equal((await readIt(early.body.id)).body.error, "server_stopped");
      const late = await web(input);
      gate.set(late.body.id, EXPLAINING);
      await readIt(late.body.id);
      gate.forget(late.body.id);
      assert.equal((await readIt(late.body.id)).body.state, "partial");
      assert.equal((await call("POST", `/web/checks/${late.body.id}/explain`)).status, 410);
    },
  },
  {
    name: "own server sends nonsense that quotes the text",
    run: async (word, input) => {
      const { body } = await web(input);
      for (const raw of [`{"error": "${word}"}`, `not json ${word}`, JSON.stringify({ id: body.id, state: word })]) {
        gate.interrupt = [{ status: 200, raw }];
        assert.equal((await readIt(body.id)).status, 503);
      }
      gate.interrupt = [{ status: 400, body: { error: word } }];
      assert.equal((await web(input)).status, 503);
    },
  },
  {
    name: "own server full, down or too many open: no row",
    rows: 0,
    run: async (word, input) => {
      gate.createAnswer = { status: 503, body: { error: "busy", waitSeconds: 70 } };
      assert.equal((await web(input)).body.error, "busy");
      gate.createAnswer = DOWN;
      assert.equal((await web(input)).body.error, "server_down");
      gate.createAnswer = { status: 429, body: { error: "too_many_open" } };
      for (const answer of [await web(input), await api(input), await api({ ...input, allow_backup: true })]) {
        assert.deepEqual([answer.status, answer.body.error, typeof answer.body.message], [429, "too_many_open", "string"]);
      }
    },
  },
  {
    name: "own server, a database error when saving the row",
    rows: 0,
    run: async (word, input) => {
      failQuery("INSERT INTO checks", word);
      assert.equal((await web(input)).status, 500);
      assert.equal((await api(input)).status, 500);
      assert.equal(gate.count("DELETE", "/jobs/"), 2);
    },
  },
  {
    name: "own server, a database error when saving the answer",
    rows: 2,
    run: async (word, input) => {
      const { body } = await web(input);
      gate.set(body.id, done(word));
      failQuery("UPDATE checks", word);
      assert.equal((await readIt(body.id)).status, 500);
      gate.nextSteps = [{}, done(word)];
      assert.equal((await api(input)).status, 500);
    },
  },
  {
    name: "OpenRouter on the web, flag and pass",
    rows: 2,
    run: async (word, input) => {
      gate.status.ready = false;
      openRouter(orFlag(word), orPass);
      const flag = await web({ ...input, provider: "openrouter" });
      assert.equal(flag.status, 200);
      assert.deepEqual(flag.body.broken, explained(word));
      assert.equal((await web({ ...input, provider: "openrouter" })).body.result, "pass");
    },
  },
  {
    name: "OpenRouter, unusable replies that quote the word, then a good one",
    rows: 2,
    run: async (word, input) => {
      gate.status.ready = false;
      openRouter(`Sure! ${word} is bad`, orFlag(word));
      const { status, body } = await web({ ...input, provider: "openrouter" });
      assert.equal(status, 200);
      assert.deepEqual(body.broken, explained(word));
    },
  },
  {
    name: "OpenRouter, unusable twice, with the word in the rule's place and as the model's name",
    rows: 2,
    run: async (word, input) => {
      gate.status.ready = false;
      openRouter(JSON.stringify({ result: "flag", broken: [{ rule: word, reason: word }] }), {
        status: 200,
        body: JSON.stringify({ model: `the text said ${word}`, choices: [{ message: { content: `{"result": "${word}"}` } }] }),
      });
      assert.equal((await web({ ...input, provider: "openrouter" })).body.error, "model_unavailable");
    },
  },
  {
    name: "OpenRouter fails: 500 twice, 400, no JSON, network error",
    rows: 7,
    run: async (word, input) => {
      const ask = () => web({ ...input, provider: "openrouter" });
      gate.status.ready = false;
      openRouter({ status: 500, body: `failed on ${word}` });
      assert.equal((await ask()).status, 503);
      openRouter({ status: 400, body: `flagged: ${word}` });
      assert.equal((await ask()).status, 502);
      openRouter({ status: 200, body: `<html>${word}` });
      assert.equal((await ask()).status, 503);
      openRouter(new TypeError(`fetch failed: ${word}`, { cause: { code: word } }));
      assert.equal((await ask()).status, 503);
    },
  },
  {
    name: "OpenRouter, a database error when saving the answer",
    run: async (word, input) => {
      gate.status.ready = false;
      openRouter(orFlag(word));
      failQuery("UPDATE checks", word);
      assert.equal((await web({ ...input, provider: "openrouter" })).status, 500);
    },
  },
  {
    name: "the API: own server, partial then explained",
    run: async (word, input) => {
      gate.nextSteps = [{}, EXPLAINING, PARTIAL];
      gate.afterExplain = [done(word)];
      const { status, body } = await api(input);
      assert.equal(status, 200);
      assert.deepEqual(body.broken, explained(word));
      assert.deepEqual(body.reasons, [`It says ${word}.`]);
    },
  },
  {
    name: "the API without backup: failed, and gone in the middle",
    rows: 2,
    run: async (word, input) => {
      gate.nextSteps = [{}, { state: "failed", place: 0, waitSeconds: 0, error: "too_long" }];
      assert.equal((await api(input)).body.error, "too_long");
      gate.nextSteps = [{}];
      const waiting = api(input);
      while (gate.jobs.size === 0) await new Promise((r) => setTimeout(r, 2));
      gate.jobs.clear();
      assert.equal((await waiting).body.error, "server_stopped");
    },
  },
  {
    name: "the API with backup: our server down, and failed first",
    rows: 3,
    run: async (word, input) => {
      openRouter(orFlag(word));
      gate.createAnswer = DOWN;
      const backup = { ...input, allow_backup: true };
      const first = await api(backup);
      assert.deepEqual([first.body.provider, first.body.broken], ["openrouter", explained(word)]);
      gate.createAnswer = null;
      gate.nextSteps = [{}, { state: "failed", place: 0, waitSeconds: 0, error: "too_long" }];
      assert.deepEqual((await api(backup)).body.broken, explained(word));
    },
  },
  {
    name: "the API, the caller leaves",
    run: async (word, input) => {
      const req = httpRequest(`${baseUrl}/check`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` } });
      req.on("error", () => {});
      req.end(JSON.stringify(input));
      while (gate.count("GET", "/jobs/") === 0) await new Promise((r) => setTimeout(r, 2));
      req.destroy();
      while (gate.count("DELETE", "/jobs/") === 0) await new Promise((r) => setTimeout(r, 2));
      await new Promise((r) => setTimeout(r, 50));
    },
  },
];

const newWord = () => `Marker${randomUUID().replace(/-/g, "")}`;
const count = async (where = "true") => (await realQuery<{ n: number }>(`SELECT count(*)::int AS n FROM checks WHERE ${where}`)).rows[0]!.n;

for (const way of WAYS) {
  test(`not saved: ${way.name}`, async () => {
    const word = newWord();
    const before = await count();
    await way.run(word, { text: `This text says ${word} once.`, rules: RULES, save_text: false });
    mock.restoreAll();
    assert.equal((await count()) - before, way.rows ?? 1, "rows made");
    const kept = await everything(pool);
    assert.ok(!kept.includes(word), "the word is in the database");
    assert.ok(!logs.join("\n").includes(word), `the word is in the log:\n${logs.join("\n")}`);
    assert.equal(await count("NOT text_saved AND (text IS NOT NULL OR reasons <> '[]'::jsonb)"), 0);
  });

  test(`saved: ${way.name}`, async () => {
    const word = newWord();
    const text = `This text says ${word} once.`;
    // The rules and the reasons stay out of the log too.
    const secretRule = `rule${newWord()}`;
    await way.run(word, { text, rules: [secretRule, "be polite"] });
    mock.restoreAll();
    const { rows } = await pool.query("SELECT text_saved, broken, reasons, status, result FROM checks WHERE text = $1", [text]);
    assert.equal(rows.length, way.rows ?? 1, "rows made");
    assert.ok(rows.every((row) => row.text_saved));
    const log = logs.join("\n");
    assert.ok(!log.includes(word) && !log.includes(secretRule), `the text or a rule is in the log:\n${log}`);
    if (way.name.includes("flag, read twice") || way.name.includes("explained")) {
      assert.deepEqual(rows[0].broken, explained(word));
      assert.deepEqual(rows[0].reasons, [`It says ${word}.`]);
    }
    if (way.name.includes("unusable")) {
      const kept = await pool.query("SELECT raw_reply FROM quarantine WHERE text = $1", [text]);
      assert.ok(kept.rows.length > 0 && kept.rows.every((row) => row.raw_reply.includes(word)));
    }
  });
}

test("not saved: what the row does keep, and why a reply was unusable", async () => {
  const word = newWord();
  const input = { text: `Says ${word}.`, rules: RULES, save_text: false };
  const { body } = await web(input);
  gate.set(body.id, done(word));
  await readIt(body.id);
  const own = await pool.query("SELECT text, text_saved, rules, status, result, broken, reasons, model FROM checks WHERE job_id = $1", [body.id]);
  assert.deepEqual(own.rows[0], {
    text: null,
    text_saved: false,
    rules: RULES,
    status: "ok",
    result: "flag",
    broken: [{ rule: 0, reason: null, words: null }],
    reasons: [],
    model: "d3:4b + gemma4:e4b",
  });
  // Once the gate forgot it, the row only knows pass or flag and the rules.
  gate.forget(body.id);
  const later = await readIt(body.id);
  assert.deepEqual([later.body.state, later.body.result, later.body.broken], ["partial", "flag", [{ rule: 0, reason: null, words: null }]]);

  gate.status.ready = false;
  openRouter(`Bad ${word}`);
  await web({ ...input, provider: "openrouter" });
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM quarantine WHERE rules = $1", [JSON.stringify(RULES)])).rows[0].n, 0);
  const last = await pool.query("SELECT status, text_saved FROM checks ORDER BY id DESC LIMIT 2");
  assert.deepEqual(last.rows, Array(2).fill({ status: "failed", text_saved: false }));
  assert.equal(logs.filter((line) => line.includes("not kept") && line.includes("Model reply was not valid JSON")).length, 2);
});

test("save_text must be true or false, on both routes; the speed limit and the gate aren't reached", async () => {
  for (const save_text of [null, "false", 0, 1, [], {}]) {
    for (const answer of [await web({ text: "a", rules: ["b"], save_text }), await api({ text: "a", rules: ["b"], save_text })]) {
      assert.deepEqual([answer.status, answer.body.message], [400, "save_text must be true or false"]);
    }
  }
  assert.equal(gate.seen.length, 0);
});

test("not saved: words from the gate are checked, and an older gate's words are not used", async () => {
  const input = { text: "Says hello.", rules: RULES, save_text: false };
  const { body } = await web(input);
  const details = (words: unknown) => ({ ...done("x"), details: [{ rule: 0, words, reason: "Why." }] });
  gate.set(body.id, details("w".repeat(2001)));
  assert.equal((await readIt(body.id)).status, 503);
  gate.set(body.id, details(7));
  assert.equal((await readIt(body.id)).status, 503);
  gate.set(body.id, details("  "));
  assert.equal((await readIt(body.id)).body.broken[0].words, null);
  gate.set(body.id, { ...details("HELLO"), exactWords: undefined });
  assert.deepEqual((await readIt(body.id)).body.broken, [{ rule: 0, reason: "Why.", words: null }]);
});

test("the site sends the visitor's code to the gate, never the address; the API sends the person's", async () => {
  await web({ text: "a", rules: ["b"] });
  gate.nextSteps = [{}, PASS];
  await api({ text: "a", rules: ["b"] });
  const visitors = gate.seen.filter((s) => s.method === "POST").map((s) => (s.body as Body).visitor);
  assert.equal(visitors.length, 2);
  assert.ok(visitors.every((v) => /^[0-9a-f]{64}$/.test(v)));
  assert.notEqual(visitors[0], visitors[1]);
});
