// The daily cleanup, called by a Vercel schedule: deletes everything older than 90 days, and sends the notices that are
// still waiting. Vercel doesn't repeat a failed run and can start the same one twice, so every step can run again:
// a missed day is caught up by the next run. It answers and logs only numbers.
import { createHash, timingSafeEqual } from "node:crypto";
import type { Answer } from "./answers.js";
import { pool } from "./db.js";
import { describeError, logOnce } from "./log.js";
import { sendNotice } from "./notices.js";
import { OLD_WINDOW, take } from "./speed.js";

const KEEP = "interval '90 days'";
// The big one last, so it can't use up the time of the others.
const TABLES = ["feedback", "quarantine", "checks"] as const;
// Different from the ones in src/reservations.ts and src/feedback.ts.
const NOTICE_LOCK_ID = 727_003;
const MIN_SECRET_CHARS = 16;

// Tests change these. A run on Vercel may take 300 s; what isn't deleted within budgetMs waits for the next run.
// Neon's free plan ends at 1 GB.
export const cleanupSettings = { batch: 1_000, budgetMs: 200_000, noticeBytes: 700_000_000 };

const hash = (value: string) => createHash("sha256").update(value).digest();

// Vercel sends "Authorization: Bearer <CRON_SECRET>". Hashed first, so the comparison takes the same time for any length.
export function cronAllowed(authorization: string | undefined): boolean {
  const secret = process.env.CRON_SECRET?.trim() ?? "";
  if (secret.length < MIN_SECRET_CHARS) {
    logOnce(
      secret
        ? `The daily cleanup can't run: CRON_SECRET is shorter than ${MIN_SECRET_CHARS} characters.`
        : "The daily cleanup can't run: CRON_SECRET is not set.",
    );
    return false;
  }
  return timingSafeEqual(hash(authorization ?? ""), hash(`Bearer ${secret}`));
}

// Deletes in batches, each its own transaction, until nothing old is left or the time is up.
async function deleteOld(table: (typeof TABLES)[number], deadline: number, onDeleted: (rows: number) => void): Promise<void> {
  while (Date.now() < deadline) {
    const { rowCount } = await pool.query(
      `DELETE FROM ${table} WHERE id IN (
         SELECT id FROM ${table} WHERE created_at < now() - ${KEEP} ORDER BY created_at LIMIT $1
       )`,
      [cleanupSettings.batch],
    );
    onDeleted(rowCount ?? 0);
    if ((rowCount ?? 0) < cleanupSettings.batch) return;
  }
}

// One notice for all messages still without one, and one if the database is getting full. A lock is held until the
// notices are out and marked, so of two runs at the same moment only one sends; the other skips this step.
async function sendWaitingNotices(): Promise<{ waiting: number; databaseMb: number; notices: number }> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const size = await client.query<{ bytes: string }>("SELECT pg_database_size(current_database()) AS bytes");
    const bytes = Number(size.rows[0]!.bytes);
    const databaseMb = Math.round(bytes / 1_000_000);
    const lock = await client.query<{ mine: boolean }>("SELECT pg_try_advisory_xact_lock($1) AS mine", [NOTICE_LOCK_ID]);
    if (!lock.rows[0]!.mine) {
      await client.query("ROLLBACK");
      return { waiting: 0, databaseMb, notices: 0 };
    }
    // A message from the last minute may have its own notice on the way.
    const { rows } = await client.query<{ id: string }>(
      "SELECT id FROM feedback WHERE notified_at IS NULL AND created_at < now() - interval '1 minute'",
    );
    // Once an hour at most, so a second run right after the first one doesn't send it again.
    const full = bytes > cleanupSettings.noticeBytes && (await take("notice:database-size", { max: 1, window: "hour" }, client)).ok;

    // Nothing but the last UPDATE can fail after a notice is out.
    let notices = 0;
    if (full && (await sendNotice("The database is getting full", `The database has ${databaseMb} MB. Neon's free plan ends at 1 GB.`))) {
      notices++;
    }
    if (rows.length > 0) {
      const count = rows.length === 1 ? "1 message is" : `${rows.length} messages are`;
      if (await sendNotice(`Feedback: ${count} waiting`, `${count} waiting. Read them in the feedback table.`)) {
        notices++;
        await client.query("UPDATE feedback SET notified_at = now() WHERE id = ANY($1)", [rows.map((row) => row.id)]);
      }
    }
    await client.query("COMMIT");
    return { waiting: rows.length, databaseMb, notices };
  } catch (err) {
    await client.query("ROLLBACK").catch((rollbackErr: Error) => (broken = rollbackErr));
    throw err;
  } finally {
    client.release(broken);
  }
}

// One step failing never stops the others, but then the answer is 500, so the run shows up as failed on Vercel.
export async function cleanup(): Promise<Answer> {
  const deadline = Date.now() + cleanupSettings.budgetMs;
  const numbers: Record<string, number> = { feedback: 0, quarantine: 0, checks: 0, waiting: 0, databaseMb: 0, notices: 0, failed: 0 };
  const step = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (err) {
      numbers.failed!++;
      console.error(`Cleanup: ${name} failed:`, describeError(err));
    }
  };

  // Codes made from addresses. New checks delete them too, but on a quiet day this is the only one that does.
  await step("speed_limits", async () => {
    await pool.query(`DELETE FROM speed_limits WHERE window_start < now() - ${OLD_WINDOW}`);
  });
  for (const table of TABLES) {
    await step(table, () => deleteOld(table, deadline, (rows) => void (numbers[table]! += rows)));
  }
  await step("notices", async () => void Object.assign(numbers, await sendWaitingNotices()));

  console.log(`Cleanup: ${Object.entries(numbers).map(([name, value]) => `${name} ${value}`).join(", ")}`);
  return { status: numbers.failed ? 500 : 200, body: numbers };
}
