import { after, afterEach, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { app } from "../src/app.js";
import { pool } from "../src/db.js";
import { createKey, KeyError, rotateKey } from "../src/keys.js";
import { speedLimit } from "../src/limits.js";

// The website's checks with OpenRouter. There is no own server here, so it is down and OpenRouter may step in. The speed
// limit has its own tests (speed-limit.test.ts).
speedLimit.perMinute = 1_000_000;

let server: Server;
let baseUrl: string;
const realFetch = globalThis.fetch;
const originalLimit = process.env.DAILY_CHECK_LIMIT;
// Every row these tests create starts with this, so after() can remove exactly those rows.
const MARKER = "web-test-";
const TODAY = "provider = 'openrouter' AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'";
const WEBSITE = "name = 'website' AND key_hash = 'website:no-key'";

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
  await pool.query("DELETE FROM checks WHERE text LIKE $1", [`${MARKER}%`]);
  await pool.query("DELETE FROM quarantine WHERE text LIKE $1", [`${MARKER}%`]);
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  await pool.end();
});

const marked = () => MARKER + randomUUID();

function postWeb(body: unknown, raw?: string) {
  return realFetch(`${baseUrl}/web/checks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: raw ?? JSON.stringify(body),
  });
}

const check = (text = marked(), rules = ["be nice"]) => postWeb({ text, rules, provider: "openrouter" });

type WebBody = { checksLeft: number | null; limit: number | null; resetsAt: string; error?: string } & Record<string, unknown>;

async function status(): Promise<WebBody> {
  const res = await realFetch(`${baseUrl}/web/status`);
  assert.equal(res.status, 200);
  return (await res.json()) as WebBody;
}

async function countToday(where = "TRUE"): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM checks WHERE ${TODAY} AND ${where}`,
  );
  return rows[0]!.count;
}
const websiteToday = () =>
  countToday(`api_key_id = (SELECT id FROM api_keys WHERE ${WEBSITE})`);

// Allows exactly `extra` more checks today for everyone together.
async function allowTotal(extra: number) {
  process.env.DAILY_CHECK_LIMIT = String((await countToday()) + extra);
}

// Sets the website's limit so exactly `extra` more web checks are allowed today, runs fn, and always
// puts the old limit back, even when fn fails. Returns the limit that was set.
async function withWebsiteLimit(extra: number, fn: (limit: number) => Promise<void>): Promise<void> {
  const { rows } = await pool.query<{ daily_limit: number }>(`SELECT daily_limit FROM api_keys WHERE ${WEBSITE}`);
  assert.equal(rows.length, 1, "migration 006 must have run");
  const original = rows[0]!.daily_limit;
  const limit = (await websiteToday()) + extra;
  await pool.query(`UPDATE api_keys SET daily_limit = $1 WHERE ${WEBSITE}`, [limit]);
  try {
    await fn(limit);
  } finally {
    await pool.query(`UPDATE api_keys SET daily_limit = $1 WHERE ${WEBSITE}`, [original]);
  }
}

const PASS = '{"result": "pass", "broken": []}';

// Answers OpenRouter calls in order: a number is an error status, a string is the model's reply.
// After the list runs out, it answers PASS. Returns the call count. Nothing reaches the real model.
function fakeModel(steps: (number | string)[] = [], delayMs = 0) {
  let calls = 0;
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).startsWith("https://openrouter.ai/")) return realFetch(input, init);
    const step = steps[calls++] ?? PASS;
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (typeof step === "number") return new Response("upstream error", { status: step });
    return new Response(JSON.stringify({ model: "fake/model", choices: [{ message: { content: step } }] }));
  });
  return () => calls;
}

function assertResetsAt(body: WebBody) {
  const resetsAt = new Date(body.resetsAt);
  assert.equal(resetsAt.toISOString(), body.resetsAt);
  assert.equal(resetsAt.getUTCHours() + resetsAt.getUTCMinutes() + resetsAt.getUTCSeconds(), 0);
  assert.ok(resetsAt.getTime() > Date.now() && resetsAt.getTime() - Date.now() <= 24 * 3600 * 1000);
}

test("POST /web/checks works without a key, and POST /check still needs one", async () => {
  await allowTotal(100);
  const modelCalls = fakeModel([
    JSON.stringify({ result: "flag", broken: [{ rule: 1, reason: "Promises guaranteed weight loss results", words: "Guaranteed" }] }),
  ]);
  await withWebsiteLimit(10, async (limit) => {
    const text = `${marked()} Lose weight fast, guaranteed!`;
    const res = await check(text, ["no health promises"]);
    assert.equal(res.status, 200);
    const body = (await res.json()) as WebBody;
    assert.deepEqual(
      { ...body, resetsAt: undefined },
      {
        id: null,
        state: "done",
        provider: "openrouter",
        model: "fake/model",
        result: "flag",
        reasons: ["Promises guaranteed weight loss results"],
        broken: [{ rule: 0, reason: "Promises guaranteed weight loss results", words: "guaranteed" }],
        checksLeft: 9,
        limit,
        resetsAt: undefined,
      },
    );
    assertResetsAt(body);

    // The row belongs to the website and keeps broken as returned.
    const { rows } = await pool.query(
      `SELECT checks.status, checks.broken, api_keys.name FROM checks JOIN api_keys ON api_keys.id = checks.api_key_id
       WHERE checks.text = $1`,
      [text],
    );
    assert.deepEqual(rows, [{ status: "ok", broken: body.broken, name: "website" }]);

    const keyless = await realFetch(`${baseUrl}/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: marked(), rules: ["be nice"] }),
    });
    assert.equal(keyless.status, 401);
    assert.equal(modelCalls(), 1);
  });
});

test("the website limit holds when many requests arrive at the same moment", async () => {
  await allowTotal(100);
  const modelCalls = fakeModel([], 100);
  await withWebsiteLimit(5, async (limit) => {
    const responses = await Promise.all(Array.from({ length: 30 }, () => check()));
    const counts: Record<string, number> = {};
    for (const res of responses) {
      const body = (await res.json()) as WebBody;
      const outcome = body.error ? `${res.status} ${body.error}` : String(res.status);
      counts[outcome] = (counts[outcome] ?? 0) + 1;
      assert.equal(body.limit, limit);
      if (res.status === 429) {
        assert.equal(body.checksLeft, 0);
        assert.ok(Number(res.headers.get("retry-after")) > 0);
      }
    }
    assert.deepEqual(counts, { "200": 5, "429 key_daily_limit_reached": 25 });
    assert.equal(modelCalls(), 5);
    assert.equal((await status()).checksLeft, 0);
  });
});

test("the total limit also stops the website, and checksLeft is the smaller number", async () => {
  const modelCalls = fakeModel();
  await withWebsiteLimit(10, async (limit) => {
    await allowTotal(2);
    assert.equal((await status()).checksLeft, 2);

    const first = await check();
    assert.equal(first.status, 200);
    assert.equal(((await first.json()) as WebBody).checksLeft, 1);
    assert.equal((await check()).status, 200);

    const stopped = await check();
    assert.equal(stopped.status, 429);
    const body = (await stopped.json()) as WebBody;
    // limit stays the website's; error says the total limit stopped it.
    assert.equal(body.error, "daily_limit_reached");
    assert.equal(body.limit, limit);
    assert.equal(body.checksLeft, 0);
    assertResetsAt(body);
    assert.equal(modelCalls(), 2);

    // The website still has 8 of its own left, but the total has none.
    const now = await status();
    assert.deepEqual({ checksLeft: now.checksLeft, limit: now.limit }, { checksLeft: 0, limit });

    // Never below 0, even when the total limit was lowered below today's count.
    process.env.DAILY_CHECK_LIMIT = "0";
    assert.equal((await status()).checksLeft, 0);
  });
});

test("checksLeft is right after a success, after a failed call with a retry, and on a 429", async () => {
  await allowTotal(100);
  mock.method(console, "warn", () => {});
  const modelCalls = fakeModel([PASS, 503, PASS]);
  await withWebsiteLimit(4, async () => {
    assert.equal((await status()).checksLeft, 4);

    const success = await check();
    assert.equal(success.status, 200);
    assert.equal(((await success.json()) as WebBody).checksLeft, 3);

    // The failed first try and the retry both count.
    const retried = await check();
    assert.equal(retried.status, 200);
    assert.equal(((await retried.json()) as WebBody).checksLeft, 1);
    assert.equal(modelCalls(), 3);

    assert.equal((await check()).status, 200);
    const limited = await check();
    assert.equal(limited.status, 429);
    assert.equal(((await limited.json()) as WebBody).checksLeft, 0);
    assert.equal(modelCalls(), 4);
    assert.equal((await status()).checksLeft, 0);
  });
});

test("400, 413, 502, 503 and 500 answers of /web/checks also carry the checks left", async () => {
  await allowTotal(100);
  mock.method(console, "warn", () => {});
  mock.method(console, "error", () => {});
  await withWebsiteLimit(10, async (limit) => {
    const expectAnswer = async (res: Response, status: number, checksLeft: number, error?: string) => {
      assert.equal(res.status, status);
      assert.match(res.headers.get("content-type") ?? "", /application\/json/);
      const body = (await res.json()) as WebBody;
      if (error) assert.equal(body.error, error);
      assert.equal(body.checksLeft, checksLeft, `checksLeft for ${status}`);
      assert.equal(body.limit, limit);
      assertResetsAt(body);
    };
    // Rejected input never counts.
    const modelCalls = fakeModel([400, 503, 503]);
    await expectAnswer(await postWeb({ text: "" , rules: ["r"], provider: "openrouter" }), 400, 10, "invalid_input");
    await expectAnswer(await postWeb(null, '{"text": '), 400, 10, "invalid_input");
    await expectAnswer(await postWeb({ text: marked(), rules: Array(21).fill("r"), provider: "openrouter" }), 413, 10, "input_too_large");
    await expectAnswer(await postWeb(null, JSON.stringify({ text: "x".repeat(101 * 1024), rules: ["r"] })), 413, 10, "input_too_large");
    assert.equal(modelCalls(), 0);
    // A config error counts once; two temporary errors count twice.
    await expectAnswer(await check(), 502, 9);
    await expectAnswer(await check(), 503, 7, "model_unavailable");
    assert.equal(modelCalls(), 3);

    // A failed final update is a 500; its pending row still counts.
    fakeModel();
    const realQuery = pool.query.bind(pool);
    mock.method(pool, "query", async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("UPDATE checks SET status = 'ok'")) throw new Error("db down");
      return realQuery(sql, params);
    });
    await expectAnswer(await check(), 500, 6);
  });
});

test("if counting the checks left fails, checksLeft is null and the answer is unchanged", async () => {
  await allowTotal(100);
  mock.method(console, "error", () => {});
  fakeModel();
  await withWebsiteLimit(10, async () => {
    // The reservation counts on its own connection; only the count after the check goes through pool.query.
    const realQuery = pool.query.bind(pool);
    mock.method(pool, "query", async (sql: string, params?: unknown[]) => {
      if (sql.includes("count(*)")) throw new Error("db down");
      return realQuery(sql, params);
    });
    const res = await check();
    assert.equal(res.status, 200);
    const body = (await res.json()) as WebBody;
    assert.equal(body.result, "pass");
    assert.equal(body.checksLeft, null);
    assertResetsAt(body);

    const bad = await postWeb({ text: "", rules: ["r"] });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as WebBody).checksLeft, null);
  });
});

test("without the website row: 500 and a clear log, no model call and no row", async () => {
  const modelCalls = fakeModel();
  const consoleError = mock.method(console, "error", () => {});
  const realQuery = pool.query.bind(pool);
  mock.method(pool, "query", async (sql: string, params?: unknown[]) => {
    if (sql.includes("FROM api_keys WHERE name = $1 AND key_hash = $2")) return { rows: [] };
    return realQuery(sql, params);
  });
  const before = await countToday();

  const res = await check();
  assert.equal(res.status, 500);
  const body = (await res.json()) as WebBody;
  assert.equal(body.error, "Internal server error");
  assert.equal(body.checksLeft, null);
  assert.equal((await realFetch(`${baseUrl}/web/status`)).status, 500);

  assert.equal(modelCalls(), 0);
  assert.equal(await countToday(), before);
  const logged = consoleError.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(logged.some((message) => /"website" row in api_keys is missing.*006/.test(message)), logged.join("\n"));
});

test("GET /web/status needs no key, never calls the model, writes nothing and is not cached", async () => {
  await allowTotal(100);
  const modelCalls = fakeModel();
  const queries: string[] = [];
  const realQuery = pool.query.bind(pool);
  mock.method(pool, "query", async (sql: string, params?: unknown[]) => {
    queries.push(sql);
    return realQuery(sql, params);
  });
  await withWebsiteLimit(7, async (limit) => {
    queries.length = 0;
    const res = await realFetch(`${baseUrl}/web/status`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = (await res.json()) as WebBody;
    assert.deepEqual(Object.keys(body).sort(), ["checksLeft", "limit", "resetsAt", "server", "waitSeconds"]);
    // There is no own server in these tests, so it is down.
    assert.equal(body.server, "down");
    assert.equal(body.waitSeconds, null);
    assert.equal(body.checksLeft, 7);
    assert.equal(body.limit, limit);
    assertResetsAt(body);
    assert.ok(queries.every((sql) => sql.trimStart().startsWith("SELECT")), queries.join("\n"));
  });
  assert.equal(modelCalls(), 0);
});

test("text with <script> comes back unchanged as JSON", async () => {
  await allowTotal(100);
  const script = "<script>alert('hi')</script>";
  fakeModel([JSON.stringify({ result: "flag", broken: [{ rule: 1, reason: "Contains a script tag.", words: script }] })]);
  await withWebsiteLimit(10, async () => {
    const res = await check(`${marked()} ${script}`, ["no code"]);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
    const body = (await res.json()) as { broken: { words: string }[] };
    assert.equal(body.broken[0]!.words, script);
  });
});

// Runs the real command line, as `npm run create-key` / `rotate-key` do. The environment is inherited.
function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["--import", "tsx", "src/keys-cli.ts", ...args], (err, stdout, stderr) => {
      resolve({ code: err ? Number(err.code) : 0, stdout, stderr });
    });
  });
}

test("create-key and rotate-key refuse the name website and change nothing", async () => {
  const rowsBefore = (await pool.query("SELECT * FROM api_keys WHERE name = 'website' ORDER BY id")).rows;
  for (const args of [["create", "website"], ["create", " website ", "--limit", "5"], ["rotate", "website"]]) {
    const result = await cli(...args);
    assert.equal(result.code, 1, args.join(" "));
    assert.match(result.stderr, /reserved for the web page/);
    assert.equal(result.stdout, "");
  }
  await assert.rejects(createKey("website"), KeyError);
  await assert.rejects(rotateKey("website"), KeyError);
  assert.deepEqual((await pool.query("SELECT * FROM api_keys WHERE name = 'website' ORDER BY id")).rows, rowsBefore);
});

test("migration 006 can run twice and leaves exactly one website row", async () => {
  const sql = await readFile(new URL("../migrations/006_web_page.sql", import.meta.url), "utf8");
  const before = (await pool.query(`SELECT * FROM api_keys WHERE ${WEBSITE}`)).rows;
  await pool.query(sql);
  await pool.query(sql);
  const rows = (await pool.query("SELECT * FROM api_keys WHERE name = 'website'")).rows;
  assert.deepEqual(rows, before);
  assert.equal(rows.length, 1);
  const column = await pool.query(
    "SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'checks' AND column_name = 'broken'",
  );
  assert.deepEqual(column.rows, [{ data_type: "jsonb", is_nullable: "YES" }]);
});
