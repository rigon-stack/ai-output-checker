// Checks on our own server: their rows in the database, what the page and the API are told, and the waiting loop of
// POST /check. Shared by the web routes and POST /check, so a check is saved the same way whoever started it.
import { setTimeout as sleep } from "node:timers/promises";
import { pool } from "./db.js";
import { createCheck, explainAgain, leave, readCheck, type GateCheck, type GateError, type TooManyOpen, type Unavailable } from "./gate.js";
import type { CheckInput } from "./limits.js";
import { describeError } from "./log.js";

// A broken rule as the page and the API see it; reason and words are null until the reasons arrive, or when they
// couldn't be made.
export type BrokenSlot = { rule: number; reason: string | null; words: string | null };
export type Verdict = { result: "pass" | "flag"; reasons: string[]; broken: BrokenSlot[]; model: string | null };

// Why a check ended without an answer, as the page and the API see it.
export type FailedError = "too_long" | "server_stopped" | "model_error" | "check_expired" | "left";

// Where a check is, for the page.
export type CheckState =
  | { state: "waiting"; place: number; waitSeconds: number }
  | { state: "deciding" }
  | ({ state: "explaining" } & Verdict)
  | ({ state: "done" } & Verdict)
  | ({ state: "partial" } & Verdict)
  | { state: "failed"; error: FailedError };

const FAILED: Record<GateError, FailedError> = {
  too_long: "too_long",
  server_down: "server_stopped",
  model_error: "model_error",
};

/* ---------- rows ---------- */

type Status = "pending" | "ok" | "failed" | "left";
export type OwnRow = {
  // null: the visitor asked us not to save it.
  text: string | null;
  rules: string[];
  status: Status;
  result: "pass" | "flag" | null;
  broken: BrokenSlot[] | null;
  reasons: string[];
  model: string | null;
};

// Every query on own rows names the provider, so an id can never reach an OpenRouter row.
const OWN = "job_id = $1 AND provider = 'own'";

export async function findOwnRow(jobId: string): Promise<OwnRow | null> {
  const { rows } = await pool.query<OwnRow>(
    `SELECT text, rules, status, result, broken, reasons, model FROM checks WHERE ${OWN}`,
    [jobId],
  );
  return rows[0] ?? null;
}

export async function saveOwnRow(apiKeyId: string, { text, rules, saveText }: CheckInput, jobId: string): Promise<void> {
  await pool.query(
    "INSERT INTO checks (text, text_saved, rules, status, api_key_id, provider, job_id) VALUES ($1, $2, $3, 'pending', $4, 'own', $5)",
    // JSON.stringify because pg would otherwise send JS arrays as Postgres arrays, not JSONB.
    [saveText ? text : null, saveText, JSON.stringify(rules), apiKeyId, jobId],
  );
}

const deciderOnly = (check: GateCheck) => check.models.decider;
const bothModels = (check: GateCheck) => `${check.models.decider} + ${check.models.explainer}`;
// The broken rules without words and reasons; also all that is ever saved when the text isn't.
export const emptySlots = (broken: number[]) => broken.map((rule) => ({ rule, reason: null, words: null }));

// Brings the row up to what the gate says. Every UPDATE carries the state it starts from, so two reads at the same
// moment can't break anything, and an older answer arriving late can never undo a newer one:
// pending -> ok (pass or flag, reasons empty) -> ok with reasons; pending -> failed. Nothing ever goes back.
// Without saveText the words and reasons are left out, also when the check is done.
export async function recordCheck(check: GateCheck, saveText: boolean): Promise<void> {
  const { state, result, broken, details } = check;
  if (state === "failed") {
    await endPending(check.id, "failed");
    return;
  }
  if (result === null || broken === null) return; // waiting or deciding: nothing to save yet
  if (state === "done" && result === "flag" && details) {
    await pool.query(
      `UPDATE checks SET status = 'ok', result = 'flag', broken = $2, reasons = $3, model = $4
       WHERE ${OWN} AND (status = 'pending' OR (status = 'ok' AND result = 'flag' AND reasons = '[]'::jsonb))`,
      [
        check.id,
        JSON.stringify(saveText ? details : emptySlots(broken)),
        JSON.stringify(saveText ? details.map((d) => d.reason) : []),
        bothModels(check),
      ],
    );
    return;
  }
  // Pass or flag is known, the words and reasons are not (yet). Saved at once, so a visitor who closes the page
  // still leaves a complete answer.
  await pool.query(
    `UPDATE checks SET status = 'ok', result = $2, broken = $3, reasons = '[]'::jsonb, model = $4
     WHERE ${OWN} AND status = 'pending'`,
    [check.id, result, JSON.stringify(emptySlots(broken)), deciderOnly(check)],
  );
}

// failed: the check ended without pass or flag. left: the visitor went away first. Only ever from pending.
export async function endPending(jobId: string, status: "failed" | "left"): Promise<void> {
  await pool.query(`UPDATE checks SET status = $2 WHERE ${OWN} AND status = 'pending'`, [jobId, status]);
}

// The gate forgets a check nobody asked about for 30 s, so a visitor who closed the page early leaves a row that
// would stay pending for ever. Own rows only, never OpenRouter's. Never throws: the request carries on.
export async function sweepLeftBehind(): Promise<void> {
  try {
    await pool.query(
      `UPDATE checks SET status = 'left'
       WHERE provider = 'own' AND status = 'pending' AND created_at < now() - interval '10 minutes'`,
    );
  } catch (err) {
    console.error("Failed to mark old pending own checks as left:", describeError(err));
  }
}

/* ---------- answers ---------- */

export function stateFromGate(check: GateCheck): CheckState {
  const { state, result, broken, details } = check;
  switch (state) {
    case "waiting":
      return { state, place: check.place, waitSeconds: check.waitSeconds };
    case "deciding":
      return { state };
    case "failed":
      return { state, error: FAILED[check.error!] };
    case "done":
      if (result === "flag") {
        return { state, result, reasons: details!.map((d) => d.reason), broken: details!, model: bothModels(check) };
      }
      return { state, result: "pass", reasons: [], broken: [], model: deciderOnly(check) };
    // explaining and partial: pass or flag and the broken rules, without words and reasons.
    default:
      return { state, result: result!, reasons: [], broken: emptySlots(broken!), model: deciderOnly(check) };
  }
}

// Only for a check the gate no longer knows: the row is all there is.
export function stateFromRow(row: OwnRow): CheckState {
  if (row.status === "ok" && row.result) {
    const verdict = { result: row.result, reasons: row.reasons, broken: row.broken ?? [], model: row.model };
    // A flag whose reasons never arrived, or were not to be saved, is partial; it can't be explained again, the gate
    // forgot the text.
    const complete = row.result === "pass" || row.reasons.length > 0;
    return { state: complete ? "done" : "partial", ...verdict };
  }
  if (row.status === "left") return { state: "failed", error: "left" };
  // failed long ago (the gate's own reason is gone with it), or pending that was just set to failed.
  return { state: "failed", error: row.status === "failed" ? "check_expired" : "server_stopped" };
}

// The gate doesn't know the check any more (it restarted, or forgot it). With pass or flag in the row the answer is
// partial or done from the row; without, the row becomes failed: server_stopped.
export async function forgotten(jobId: string): Promise<CheckState> {
  const before = await findOwnRow(jobId);
  if (before?.status === "pending") {
    await endPending(jobId, "failed");
    const after = await findOwnRow(jobId);
    // Another read may have saved pass or flag in between; then that is the answer.
    if (after && after.status !== "failed") return stateFromRow(after);
    return { state: "failed", error: "server_stopped" };
  }
  return before ? stateFromRow(before) : { state: "failed", error: "server_stopped" };
}

/* ---------- POST /check: wait for the answer ---------- */

// Tests make these short.
export const apiTiming = { pollMs: 1_000, totalMs: 200_000, failuresInARow: 3 };

export type ApiOutcome =
  | ({ kind: "answer" } & Verdict)
  | TooManyOpen
  | Unavailable
  | { kind: "stopped"; error: "server_stopped" | "too_long" | "model_error" }
  | { kind: "gone" };

// Starts a check on our own server and reads it about once a second until it ends, at most apiTiming.totalMs in all,
// explaining again included. A partial check is explained again once. If the caller goes away (signal), the gate
// is told to drop the check. When this returns anything but an answer, the gate no longer has the check.
export async function runForApi(apiKeyId: string, input: CheckInput, person: string, signal: AbortSignal): Promise<ApiOutcome> {
  await sweepLeftBehind();
  const created = await createCheck(input.text, input.rules, person, signal);
  if (created.kind !== "created") return signal.aborted ? { kind: "gone" } : created;
  const id = created.check.id;
  try {
    await saveOwnRow(apiKeyId, input, id);
  } catch (err) {
    await leave(id);
    throw err;
  }

  try {
    return await waitForAnswer(created.check, input, signal);
  } catch (err) {
    // A database error while waiting: the check must not keep running on our server without anyone reading it.
    await leave(id);
    throw err;
  }
}

async function waitForAnswer(first: GateCheck, { text, rules, saveText }: CheckInput, signal: AbortSignal): Promise<ApiOutcome> {
  const id = first.id;
  const deadline = Date.now() + apiTiming.totalMs;
  let latest: GateCheck = first;
  let failures = 0;
  let explainedAgain = false;

  // Ends without an answer: the gate drops the check. With pass or flag known, the answer is partial.
  const stop = async (error: "server_stopped" | "too_long" | "model_error"): Promise<ApiOutcome> => {
    await leave(id);
    if (latest.result) return { kind: "answer", ...verdictOf(stateFromGate({ ...latest, state: "partial" })) };
    await endPending(id, "failed");
    return { kind: "stopped", error };
  };

  while (true) {
    const remaining = deadline - Date.now();
    if (signal.aborted) {
      await leave(id);
      await endPending(id, "left");
      return { kind: "gone" };
    }
    if (remaining <= 0) return stop("server_stopped");
    try {
      await sleep(Math.min(apiTiming.pollMs, remaining), undefined, { signal });
    } catch {
      continue; // the caller left; handled at the top
    }
    const read = await readCheck(id, text, rules, signal);
    if (signal.aborted) continue;
    if (read.kind === "unreachable") {
      if (++failures >= apiTiming.failuresInARow) return stop("server_stopped");
      continue;
    }
    failures = 0;
    if (read.kind === "unknown") return stop("server_stopped");

    const check = read.check;
    await recordCheck(check, saveText);
    // A later read never forgets pass or flag; keep the newest that has it.
    if (check.result || !latest.result) latest = check;
    if (check.state === "done") return { kind: "answer", ...verdictOf(stateFromGate(check)) };
    if (check.state === "failed") {
      await leave(id);
      return { kind: "stopped", error: FAILED[check.error!] as "server_stopped" | "too_long" | "model_error" };
    }
    if (check.state === "partial") {
      if (explainedAgain) return { kind: "answer", ...verdictOf(stateFromGate(check)) };
      explainedAgain = true;
      const again = await explainAgain(id, text, rules, signal);
      // Anything but "explaining again" ends here, with pass or flag and without the missing reasons.
      if (again.kind !== "check") {
        await leave(id);
        return { kind: "answer", ...verdictOf(stateFromGate(check)) };
      }
    }
  }
}

function verdictOf(state: CheckState): Verdict {
  if (!("result" in state)) throw new Error(`No verdict in state ${state.state}`);
  const { result, reasons, broken, model } = state;
  return { result, reasons, broken, model };
}
