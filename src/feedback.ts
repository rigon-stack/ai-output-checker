// POST /web/feedback: save the message first, then tell ourselves about it. A message, an email or a key is never logged.
import type { Answer } from "./answers.js";
import { pool } from "./db.js";
import { MESSAGES_PER_DAY, MESSAGES_PER_HOUR, NOTICES_PER_DAY, validateFeedback, type Feedback, type FeedbackTopic } from "./limits.js";
import { describeError } from "./log.js";
import { sendNotice } from "./notices.js";
import { nextResetAt } from "./reservations.js";
import { take } from "./speed.js";

// Any fixed number, different from the one in src/reservations.ts.
const FEEDBACK_LOCK_ID = 727_002;

type Saved = { ok: true; id: string; today: number } | { ok: false; retryAfterSeconds: number };

function tooManyMessages(retryAfterSeconds: number): Answer {
  return {
    status: 429,
    headers: { "Retry-After": String(retryAfterSeconds) },
    body: { error: "too_many_messages", message: "Too many messages. Please try again later.", retryAfterSeconds },
  };
}

// Both limits and the message are one transaction: a message that is refused or can't be saved uses up nothing.
// today is how many messages there are now, this one included.
async function save({ message, topic, email }: Feedback, visitor: string): Promise<Saved> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    // READ COMMITTED, so the count sees messages saved while this transaction waited for the lock.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const own = await take(visitor, { max: MESSAGES_PER_HOUR, window: "hour" }, client);
    if (!own.ok) {
      await client.query("ROLLBACK");
      return own;
    }
    await client.query("SELECT pg_advisory_xact_lock($1)", [FEEDBACK_LOCK_ID]);
    const { rows } = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM feedback
       WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
    );
    const before = rows[0]!.count;
    if (before >= MESSAGES_PER_DAY) {
      await client.query("ROLLBACK");
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((nextResetAt().getTime() - Date.now()) / 1000)) };
    }
    const saved = await client.query<{ id: string }>(
      "INSERT INTO feedback (topic, message, email) VALUES ($1, $2, $3) RETURNING id",
      [topic, message, email],
    );
    await client.query("COMMIT");
    return { ok: true, id: saved.rows[0]!.id, today: before + 1 };
  } catch (err) {
    // A connection that can't roll back is thrown away rather than returned to the pool with the lock.
    await client.query("ROLLBACK").catch((rollbackErr: Error) => (broken = rollbackErr));
    throw err;
  } finally {
    client.release(broken);
  }
}

// Never throws. Without notified_at the daily cleanup counts the message among those that are waiting.
async function notify(id: string, topic: FeedbackTopic | null): Promise<void> {
  const about = topic ?? "no topic";
  if (!(await sendNotice(`New feedback: ${about}`, `There is a new message (${about}). Read it in the feedback table.`))) return;
  try {
    await pool.query("UPDATE feedback SET notified_at = now() WHERE id = $1", [id]);
  } catch (err) {
    console.error("Failed to mark a message as notified:", describeError(err));
  }
}

// Returns the answer, and the notice to send once the answer is out. A failing save rejects and becomes a 500.
export async function sendFeedback(body: unknown, visitor: string): Promise<{ answer: Answer; notify?: () => Promise<void> }> {
  const validation = validateFeedback(body);
  if (!validation.ok) {
    const { status, error, message } = validation.error;
    return { answer: { status, body: { error, message } } };
  }
  const saved = await save(validation.value, visitor);
  if (!saved.ok) return { answer: tooManyMessages(saved.retryAfterSeconds) };
  const answer: Answer = { status: 201, body: { ok: true } };
  if (saved.today > NOTICES_PER_DAY) return { answer };
  return { answer, notify: () => notify(saved.id, validation.value.topic) };
}
