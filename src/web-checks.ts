// The new page's checks: start one, read where it is, explain again, leave. Each returns the answer to send;
// src/app.ts adds the checks left, provider and Cache-Control. Nothing here ever goes to OpenRouter by itself.
import { notFound, ownUnavailable, tooManyChecks, tooManyOpen, type Answer } from "./answers.js";
import { createCheck, explainAgain, leave, readCheck, serverStatus, UUID } from "./gate.js";
import type { ApiKey } from "./keys.js";
import { readFlag, validateCheckRequest, type CheckInput } from "./limits.js";
import { endPending, findOwnRow, forgotten, recordCheck, saveOwnRow, stateFromGate, stateFromRow, sweepLeftBehind, type OwnRow } from "./own-checks.js";
import { takeStart } from "./speed.js";

// POST /web/checks. Order: validate, speed limit, then our own server or (only when asked) OpenRouter.
export async function startWebCheck(
  website: ApiKey,
  body: unknown,
  visitor: string,
  runBackup: (input: CheckInput) => Promise<Answer>,
): Promise<Answer> {
  const validation = validateCheckRequest(body);
  if (!validation.ok) {
    const { status, error, message } = validation.error;
    return { status, body: { error, message } };
  }
  const provider = (body as Record<string, unknown>).provider ?? "own";
  if (provider !== "own" && provider !== "openrouter") {
    return { status: 400, body: { error: "invalid_input", message: 'provider must be "own" or "openrouter"' } };
  }

  const saveText = readFlag(body, "save_text", true);
  if (!saveText.ok) {
    const { status, error, message } = saveText.error;
    return { status, body: { error, message } };
  }
  const input = { ...validation.value, saveText: saveText.value };

  // A check our server turns away as busy or down has still used one of the five; that keeps the line fair.
  const speed = await takeStart(visitor);
  if (!speed.ok) return tooManyChecks(speed.retryAfterSeconds);

  if (provider === "openrouter") {
    // The backup is only for when our own server can't take the check: no text goes to OpenRouter otherwise.
    const server = await serverStatus();
    if (server.kind === "up") {
      return { status: 409, body: { error: "own_server_available", waitSeconds: server.waitSeconds } };
    }
    const answer = await runBackup(input);
    // The same shape as a finished own check.
    return answer.status === 200 ? { status: 200, body: { id: null, state: "done", ...answer.body } } : answer;
  }

  await sweepLeftBehind();
  const created = await createCheck(input.text, input.rules, visitor);
  if (created.kind === "too_many_open") return tooManyOpen();
  // Busy or down: no row, and never OpenRouter by itself; the page asks the visitor first.
  if (created.kind === "busy") return ownUnavailable("busy", created.waitSeconds);
  if (created.kind === "down") return ownUnavailable("server_down");
  const { check } = created;
  try {
    await saveOwnRow(website.id, input, check.id);
  } catch (err) {
    // A check without a row must not run: tell the gate to drop it, then answer 500.
    await leave(check.id);
    throw err;
  }
  return { status: 202, body: { id: check.id, ...stateFromGate(check) } };
}

// The row of an own check, or null for anything else: a bad id, an unknown id, an OpenRouter row.
async function ownRow(id: string): Promise<OwnRow | null> {
  return UUID.test(id) ? findOwnRow(id.toLowerCase()) : null;
}

// GET /web/checks/:id. Saves pass or flag as soon as the gate has it, and the words and reasons when they arrive.
export async function readWebCheck(rawId: string): Promise<Answer> {
  const row = await ownRow(rawId);
  if (!row) return notFound();
  const id = rawId.toLowerCase();
  // The visitor left; there is nothing more to show.
  if (row.status === "left") return { status: 200, body: { id, ...stateFromRow(row) } };

  const read = await readCheck(id, row.text, row.rules);
  // Maybe only a hiccup: the row is not touched, and the page asks again.
  if (read.kind === "unreachable") return { status: 503, body: { error: "server_unreachable" } };
  if (read.kind === "unknown") return { status: 200, body: { id, ...(await forgotten(id)) } };
  await recordCheck(read.check, row.text !== null);
  return { status: 200, body: { id, ...stateFromGate(read.check) } };
}

// POST /web/checks/:id/explain: only the words and reasons, again.
export async function explainWebCheck(rawId: string): Promise<Answer> {
  const row = await ownRow(rawId);
  if (!row) return notFound();
  const id = rawId.toLowerCase();
  const again = await explainAgain(id, row.text, row.rules);
  if (again.kind === "unknown") return { status: 410, body: { error: "check_expired" } };
  // The check stays partial and can be explained again later.
  if (again.kind === "too_many_open") return tooManyOpen();
  if (again.kind === "nothing_to_explain") return { status: 409, body: { error: "nothing_to_explain" } };
  if (again.kind === "down") return ownUnavailable("server_down");
  return { status: 202, body: { id, ...stateFromGate(again.check) } };
}

// DELETE /web/checks/:id: the visitor leaves. Without an answer yet, the row becomes 'left'.
export async function leaveWebCheck(rawId: string): Promise<Answer> {
  const row = await ownRow(rawId);
  if (!row) return notFound();
  const id = rawId.toLowerCase();
  // If the gate can't be told, it drops the check by itself once nobody asks about it.
  await leave(id);
  await endPending(id, "left");
  return { status: 200, body: { id, left: true } };
}
