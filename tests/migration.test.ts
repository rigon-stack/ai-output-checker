// Migrations 007 (and 005's status list) and 008: safe to run twice, and the code that is live before the deploy keeps working.
// Each test builds its own database in a schema of its own, so the shared tables are never touched.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type pg from "pg";
import { pool } from "../src/db.js";

const dir = new URL("../migrations/", import.meta.url);
const files = (await readdir(dir)).filter((file) => file.endsWith(".sql")).sort();
const sql = Object.fromEntries(await Promise.all(files.map(async (file) => [file, await readFile(new URL(file, dir), "utf8")])));

after(() => pool.end());

// Runs fn with a client whose tables all live in a new, empty schema, then drops it.
async function inFreshSchema(fn: (db: pg.PoolClient) => Promise<void>): Promise<void> {
  const schema = `migration_test_${randomUUID().replace(/-/g, "")}`;
  const db = await pool.connect();
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET search_path TO ${schema}`);
    await fn(db);
  } finally {
    await db.query("RESET search_path");
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    db.release();
  }
}

// Like npm run migrate: every file in order, or only those up to and including `until`.
async function migrate(db: pg.PoolClient, until = files.at(-1)!): Promise<void> {
  for (const file of files.filter((f) => f <= until)) await db.query(sql[file]!);
}

// The queries of the code that is live before this deploy, copied as they are.
const OLD_TODAY = "checks.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'";
async function oldCode(db: pg.PoolClient): Promise<void> {
  const key = await db.query<{ id: string }>("SELECT id FROM api_keys WHERE name = 'website'");
  const { rows } = await db.query<{ id: string }>(
    "INSERT INTO checks (text, rules, status, api_key_id) VALUES ($1, $2, 'pending', $3) RETURNING id",
    ["old code", JSON.stringify(["be nice"]), key.rows[0]!.id],
  );
  await db.query("UPDATE checks SET status = 'ok', result = $2, reasons = $3, broken = $4, model = $5 WHERE id = $1", [
    rows[0]!.id,
    "pass",
    "[]",
    "[]",
    "fake/model",
  ]);
  await db.query("UPDATE checks SET status = 'failed' WHERE id = $1", [rows[0]!.id]);
  await db.query(`SELECT count(*)::int AS count FROM checks WHERE ${OLD_TODAY}`);
  await db.query(
    `SELECT count(*)::int AS count FROM checks JOIN api_keys ON api_keys.id = checks.api_key_id WHERE api_keys.name = $1 AND ${OLD_TODAY}`,
    ["website"],
  );
}

test("a fresh database: all migrations, twice, and again with a 'left' row in the table", async () => {
  await inFreshSchema(async (db) => {
    await migrate(db);
    await migrate(db);
    await db.query(
      "INSERT INTO checks (text, rules, status, provider, job_id) VALUES ('own', '[]', 'left', 'own', $1)",
      [randomUUID()],
    );
    // 005 runs again here and must allow 'left' too.
    await migrate(db);
    await oldCode(db);
  });
});

test("a database that stopped at 006: 007 keeps its rows and the old code, and can run again", async () => {
  await inFreshSchema(async (db) => {
    await migrate(db, "006_web_page.sql");
    await oldCode(db);
    await migrate(db);
    await migrate(db);
    const { rows } = await db.query("SELECT provider, job_id, status FROM checks");
    assert.deepEqual(rows, [{ provider: "openrouter", job_id: null, status: "failed" }]);
    // The old code still works after 007, and its rows are OpenRouter rows.
    await oldCode(db);
    const after = await db.query("SELECT DISTINCT provider FROM checks");
    assert.deepEqual(after.rows, [{ provider: "openrouter" }]);
  });
});

test("007's rules: provider, job_id and status", async () => {
  await inFreshSchema(async (db) => {
    await migrate(db);
    const insert = (provider: string, jobId: string | null, status = "pending") =>
      db.query("INSERT INTO checks (text, rules, status, provider, job_id) VALUES ('x', '[]', $1, $2, $3)", [status, provider, jobId]);
    const jobId = randomUUID();
    await insert("own", jobId);
    await insert("own", randomUUID(), "left");
    const rejected = async (run: () => Promise<unknown>, constraint: string) => {
      await db.query("SAVEPOINT s");
      await assert.rejects(run(), (err: { constraint?: string }) => err.constraint === constraint);
      await db.query("ROLLBACK TO SAVEPOINT s");
    };
    await db.query("BEGIN");
    try {
      await rejected(() => insert("ollama", null), "checks_provider_check");
      await rejected(() => insert("own", null), "checks_job_id_only_own");
      await rejected(() => insert("openrouter", randomUUID()), "checks_job_id_only_own");
      await rejected(() => insert("own", jobId), "checks_job_id_key");
      await rejected(() => insert("own", randomUUID(), "gone"), "checks_status_check");
    } finally {
      await db.query("ROLLBACK");
    }
    const table = await db.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'speed_limits' ORDER BY column_name",
    );
    assert.deepEqual(table.rows.map((r) => r.column_name), ["bucket", "count", "window_start"]);
  });
});

// The own-server queries of the code that is live before 008, copied as they are.
async function liveOwnCode(db: pg.PoolClient): Promise<void> {
  const own = "job_id = $1 AND provider = 'own'";
  const jobId = randomUUID();
  await db.query(
    "INSERT INTO checks (text, rules, status, api_key_id, provider, job_id) VALUES ($1, $2, 'pending', NULL, 'own', $3)",
    ["live code", JSON.stringify(["be nice"]), jobId],
  );
  await db.query(
    `UPDATE checks SET status = 'ok', result = $2, broken = $3, reasons = '[]'::jsonb, model = $4 WHERE ${own} AND status = 'pending'`,
    [jobId, "flag", '[{"rule":0,"reason":null,"words":null}]', "d3:4b"],
  );
  await db.query(
    `UPDATE checks SET status = 'ok', result = 'flag', broken = $2, reasons = $3, model = $4
     WHERE ${own} AND (status = 'pending' OR (status = 'ok' AND result = 'flag' AND reasons = '[]'::jsonb))`,
    [jobId, '[{"rule":0,"reason":"Rude.","words":"live"}]', '["Rude."]', "d3:4b + gemma4:e4b"],
  );
  const { rows } = await db.query(`SELECT text, rules, status, result, broken, reasons, model FROM checks WHERE ${own}`, [jobId]);
  assert.deepEqual([rows[0].text, rows[0].reasons], ["live code", ["Rude."]]);
  await db.query("INSERT INTO quarantine (text, rules, raw_reply, reason) VALUES ($1, $2, $3, $4)", ["live code", "[]", "raw", "why"]);
  await db.query(
    `UPDATE checks SET status = 'left' WHERE provider = 'own' AND status = 'pending' AND created_at < now() - interval '10 minutes'`,
  );
}

test("a database that stopped at 007: 008 keeps its rows and the live code, and can run again", async () => {
  await inFreshSchema(async (db) => {
    await migrate(db, "007_own_server.sql");
    await oldCode(db);
    await liveOwnCode(db);
    await migrate(db);
    // A row without text must survive another run of every migration, 001's NOT NULL included.
    await db.query("INSERT INTO checks (text, text_saved, rules, status) VALUES (NULL, false, '[]', 'pending')");
    await migrate(db);
    await oldCode(db);
    await liveOwnCode(db);
    const { rows } = await db.query("SELECT text_saved, count(*)::int AS n FROM checks GROUP BY 1 ORDER BY 1");
    assert.deepEqual(rows, [{ text_saved: false, n: 1 }, { text_saved: true, n: 4 }]);
  });
});

test("008's rules: no text, words or reasons on a row that isn't saved", async () => {
  await inFreshSchema(async (db) => {
    await migrate(db);
    const insert = (text: string | null, saved: boolean, broken: unknown = null, reasons: string[] = []) =>
      db.query("INSERT INTO checks (text, text_saved, rules, status, broken, reasons) VALUES ($1, $2, '[]', 'ok', $3, $4)", [
        text,
        saved,
        broken && JSON.stringify(broken),
        JSON.stringify(reasons),
      ]);
    const slot = { rule: 0, reason: null, words: null };
    await insert(null, false);
    await insert(null, false, [slot, { ...slot, rule: 1 }]);
    await insert("text", true, [{ rule: 0, reason: "Why.", words: "text" }], ["Why."]);
    const refused = (run: Promise<unknown>, constraint: string) =>
      assert.rejects(run, (err: { constraint?: string }) => err.constraint === constraint);
    await refused(insert("text", false), "checks_text_only_if_saved");
    await refused(insert(null, true), "checks_text_only_if_saved");
    await refused(insert(null, false, [slot], ["Why."]), "checks_no_words_if_not_saved");
    await refused(insert(null, false, [slot, { ...slot, words: "text" }]), "checks_no_words_if_not_saved");
    await refused(insert(null, false, [{ ...slot, reason: "Why." }]), "checks_no_words_if_not_saved");
    const { rows } = await db.query("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname LIKE '%_created_at' ORDER BY 1");
    assert.deepEqual(rows.map((r) => r.indexname), ["checks_created_at", "feedback_created_at", "quarantine_created_at"]);
  });
});
