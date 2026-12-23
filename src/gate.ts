// The only file that talks to the gate, the small program on our own server (see gate/README.md).
// Nothing the gate sends is passed on: every answer is read field by field, checked, and rebuilt as our own object.
// Anything unexpected counts as a gate error. The secret, the gate's address and the checked text are never logged.
import { cleanReason, type BrokenRule } from "./checker.js";
import { charCount, MAX_TEXT_CHARS } from "./limits.js";
import { logOnce } from "./log.js";
import { findWords } from "./words.js";

const STATUS_TIMEOUT_MS = 3_000;
const READ_TIMEOUT_MS = 5_000;
const CREATE_TIMEOUT_MS = 10_000;
// The gate's answers are small; a bigger one is not from the gate we know.
const MAX_ANSWER_CHARS = 64 * 1024;
// Model names are stored and shown; anything else is a gate error.
const MODEL_NAME = /^[\w.:/-]{1,100}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ---------- settings ---------- */

type Settings = { base: URL; secret: string };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Read on every request, so the tests can point the app at a fake gate. Missing or unusable settings mean our
// server is down; the app still starts and OpenRouter still works.
function settings(): Settings | null {
  const raw = process.env.GATE_URL?.trim();
  const secret = process.env.GATE_SECRET?.trim();
  if (!raw || !secret) {
    logOnce("Our own server is treated as down: GATE_URL or GATE_SECRET is not set.");
    return null;
  }
  let base: URL;
  try {
    base = new URL(raw);
  } catch {
    logOnce("Our own server is treated as down: GATE_URL is not a valid URL.");
    return null;
  }
  // The secret travels in a header, so it never goes over plain http, except to this machine (tests, local runs).
  const local = base.protocol === "http:" && LOCAL_HOSTS.has(base.hostname);
  if (base.protocol !== "https:" && !local) {
    logOnce("Our own server is treated as down: GATE_URL must start with https:// (http only for localhost).");
    return null;
  }
  if (base.username || base.password) {
    logOnce("Our own server is treated as down: GATE_URL must not contain credentials.");
    return null;
  }
  return { base, secret };
}

/* ---------- one request ---------- */

// What came back: a JSON answer, or nothing usable (no answer, timeout, redirect, not JSON).
type Reply = { ok: true; status: number; body: unknown } | { ok: false };

async function request(path: string, method: string, timeoutMs: number, body?: unknown, signal?: AbortSignal): Promise<Reply> {
  const config = settings();
  if (!config) return { ok: false };
  const signals = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
  try {
    const response = await fetch(new URL(path, config.base), {
      method,
      headers: {
        Authorization: `Bearer ${config.secret}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // A redirect could send the secret somewhere else.
      redirect: "error",
      signal: AbortSignal.any(signals),
    });
    const text = await response.text();
    if (response.status === 401) {
      // Our mistake, not the server's: GATE_SECRET here doesn't match the one on the server.
      console.error("The gate refused our secret (401). GATE_SECRET doesn't match the server's; treating it as down.");
      return { ok: false };
    }
    if (text.length > MAX_ANSWER_CHARS) {
      console.error(`The gate's answer to ${method} ${pathName(path)} was too long; counted as a gate error.`);
      return { ok: false };
    }
    try {
      return { ok: true, status: response.status, body: JSON.parse(text) };
    } catch {
      console.error(`The gate's answer to ${method} ${pathName(path)} wasn't JSON (${response.status}); counted as a gate error.`);
      return { ok: false };
    }
  } catch (err) {
    // Only the kind of error: a fetch error's message or cause can name the gate's address.
    if (!signal?.aborted) console.warn(`The gate didn't answer ${method} ${pathName(path)}: ${errorKind(err)}`);
    return { ok: false };
  }
}

// The route without the check's id, for log lines.
const pathName = (path: string) => path.replace(/[0-9a-f-]{36}/i, ":id");

function errorKind(err: unknown): string {
  const { name, cause } = (err ?? {}) as { name?: string; cause?: { code?: unknown } };
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  return typeof cause?.code === "string" && /^[A-Z_]+$/.test(cause.code) ? cause.code : "network error";
}

// The gate's own error code, if the body is { error: "..." }. It is logged, so only something that looks like a code.
const errorCode = (body: unknown) =>
  isObject(body) && typeof body.error === "string" && /^[a-z_]{1,40}$/.test(body.error) ? body.error : null;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

// Something the gate said that doesn't fit what it promises. Logged without the answer itself, which could quote text.
function nonsense(what: string): null {
  console.error(`The gate sent something unexpected (${what}); counted as a gate error.`);
  return null;
}

/* ---------- a check as the gate describes it ---------- */

export type GateState = "waiting" | "deciding" | "explaining" | "done" | "partial" | "failed";
// Why a check failed on the gate; server_down means Ollama stopped answering.
export type GateError = "too_long" | "server_down" | "model_error";

export type GateCheck = {
  id: string;
  state: GateState;
  place: number;
  waitSeconds: number;
  result: "pass" | "flag" | null;
  // Positions in the rules sent, from 0, each once.
  broken: number[] | null;
  // Only when state is done and the result is flag: one entry per broken rule, in the order of broken.
  details: BrokenRule[] | null;
  error: GateError | null;
  models: { decider: string; explainer: string };
};

const STATES = new Set<GateState>(["waiting", "deciding", "explaining", "done", "partial", "failed"]);
const ERRORS = new Set<GateError>(["too_long", "server_down", "model_error"]);

// Builds our own object from the gate's view of a check, or returns null if anything doesn't fit.
// text and rules are what we sent: positions must be inside the rules, and words are looked up in the text. text is
// null when the visitor asked us not to save it and it is gone here; then the gate has looked the words up.
export function readGateCheck(value: unknown, text: string | null, rules: string[], expectedId?: string): GateCheck | null {
  if (!isObject(value)) return nonsense("a check that is not an object");
  const { id, state, place, waitSeconds, result, broken, details, error, models, exactWords } = value;
  if (typeof id !== "string" || !UUID.test(id)) return nonsense("a check id that is not a UUID");
  if (expectedId !== undefined && id.toLowerCase() !== expectedId.toLowerCase()) return nonsense("another check's id");
  if (typeof state !== "string" || !STATES.has(state as GateState)) return nonsense("an unknown state");
  if (!isCount(place) || !isCount(waitSeconds)) return nonsense("a place or wait that is not a whole number");
  if (!isObject(models)) return nonsense("no models");
  const { decider, explainer } = models;
  if (typeof decider !== "string" || !MODEL_NAME.test(decider) || typeof explainer !== "string" || !MODEL_NAME.test(explainer)) {
    return nonsense("a model name");
  }

  if (result !== null && result !== "pass" && result !== "flag") return nonsense("a result that is not pass or flag");
  let positions: number[] | null = null;
  if (broken !== null) {
    if (!Array.isArray(broken)) return nonsense("broken is not a list");
    const seen = new Set<number>();
    for (const rule of broken) {
      if (!isCount(rule) || rule >= rules.length) return nonsense("a rule that doesn't exist");
      if (seen.has(rule)) return nonsense("a rule twice");
      seen.add(rule);
    }
    positions = broken as number[];
  }
  // result and broken come together: a flag names its rules, a pass names none.
  if ((result === null) !== (positions === null)) return nonsense("a result without its rules, or rules without a result");
  if (result === "flag" && positions!.length === 0) return nonsense("a flag without broken rules");
  if (result === "pass" && positions!.length > 0) return nonsense("a pass with broken rules");

  if (error !== null && !(typeof error === "string" && ERRORS.has(error as GateError))) return nonsense("an unknown error");

  // What each state must and must not carry.
  const s = state as GateState;
  const hasResult = result !== null;
  if ((s === "waiting" || s === "deciding" || s === "failed") && hasResult) return nonsense(`a result while ${s}`);
  if ((s === "explaining" || s === "partial") && result !== "flag") return nonsense(`${s} without a flag`);
  if (s === "done" && !hasResult) return nonsense("done without a result");
  if (s === "failed" && error === null) return nonsense("failed without an error");
  if (s !== "failed" && s !== "partial" && error !== null) return nonsense(`an error while ${s}`);

  let explained: BrokenRule[] | null = null;
  if (details !== null && details !== undefined) {
    if (!(s === "done" && result === "flag")) return nonsense(`words and reasons while ${s}`);
    explained = readDetails(details, positions!, text, exactWords === true);
    if (!explained) return null;
  } else if (s === "done" && result === "flag") {
    return nonsense("done without words and reasons");
  }

  return {
    id: id.toLowerCase(),
    state: s,
    place,
    waitSeconds,
    result: result as GateCheck["result"],
    broken: positions,
    details: explained,
    error: error as GateError | null,
    models: { decider, explainer },
  };
}

// The words and reasons: exactly one entry per broken rule. Words go through findWords against the original text,
// reasons through the same cleaning and length cut as OpenRouter's. Without the text, the gate's words are used, but
// only from a gate that says they are exact pieces of it (exactWords); an older one sends the model's own copy.
function readDetails(details: unknown, positions: number[], text: string | null, exactWords: boolean): BrokenRule[] | null {
  if (!Array.isArray(details) || details.length !== positions.length) return nonsense("not one explanation per broken rule");
  const byRule = new Map<number, BrokenRule>();
  for (const item of details) {
    if (!isObject(item)) return nonsense("an explanation that is not an object");
    const { rule, words, reason } = item;
    if (!isCount(rule) || !positions.includes(rule) || byRule.has(rule)) return nonsense("an explanation for the wrong rule");
    if (typeof reason !== "string" || reason.trim() === "") return nonsense("an explanation without a reason");
    if (words !== null && typeof words !== "string") return nonsense("words that are not text");
    if (words !== null && charCount(words) > MAX_TEXT_CHARS) return nonsense("words longer than any text");
    const found = text !== null ? findWords(text, words) : exactWords && words?.trim() ? words : null;
    byRule.set(rule, { rule, reason: cleanReason(reason), words: found });
  }
  return positions.map((rule) => byRule.get(rule)!);
}

/* ---------- the five things we ask ---------- */

// down: no answer, wrong secret, 5xx, not_ready or nonsense. busy: the line is too long right now.
export type Unavailable = { kind: "down" } | { kind: "busy"; waitSeconds: number };
export type ServerStatus = { kind: "up"; waitSeconds: number } | Unavailable;

const DOWN = { kind: "down" } as const;

// Never throws: any problem means down.
export async function serverStatus(): Promise<ServerStatus> {
  try {
    const reply = await request("/status", "GET", STATUS_TIMEOUT_MS);
    if (!reply.ok || reply.status !== 200) return DOWN;
    if (!isObject(reply.body)) return nonsense("a status that is not an object") ?? DOWN;
    const { ready, busy, waitSeconds } = reply.body;
    if (typeof ready !== "boolean" || typeof busy !== "boolean" || !isCount(waitSeconds)) {
      return nonsense("a status with the wrong types") ?? DOWN;
    }
    if (!ready) return DOWN;
    return busy ? { kind: "busy", waitSeconds } : { kind: "up", waitSeconds };
  } catch (err) {
    console.error("Asking the gate for its status failed:", errorKind(err));
    return DOWN;
  }
}

// This visitor's unfinished checks already take enough of our server's time.
export type TooManyOpen = { kind: "too_many_open" };
export type Created = { kind: "created"; check: GateCheck } | TooManyOpen | Unavailable;

const isTooManyOpen = (reply: { status: number; body: unknown }) =>
  reply.status === 429 && errorCode(reply.body) === "too_many_open";

// Puts a new check in the line. text and rules must already be validated (our limits match the gate's).
// visitor is the code from src/speed.ts, never an address; the gate uses it to keep the line fair.
export async function createCheck(text: string, rules: string[], visitor: string, signal?: AbortSignal): Promise<Created> {
  const reply = await request("/jobs", "POST", CREATE_TIMEOUT_MS, { text, rules, visitor }, signal);
  if (!reply.ok) return DOWN;
  if (isTooManyOpen(reply)) return { kind: "too_many_open" };
  if (reply.status === 503 && errorCode(reply.body) === "busy") {
    const wait = isObject(reply.body) ? reply.body.waitSeconds : undefined;
    return isCount(wait) ? { kind: "busy", waitSeconds: wait } : (nonsense("busy without a wait") ?? DOWN);
  }
  if (reply.status !== 202) {
    // not_ready and 5xx are the server being down; a 400 means our limits and the gate's no longer match.
    if (reply.status < 500) console.error(`The gate refused a new check (${reply.status} ${errorCode(reply.body) ?? "no code"}).`);
    return DOWN;
  }
  const check = readGateCheck(reply.body, text, rules);
  if (!check) {
    // The gate may have made the check anyway; don't leave it in the line.
    const id = isObject(reply.body) ? reply.body.id : undefined;
    if (typeof id === "string" && UUID.test(id)) await leave(id);
    return DOWN;
  }
  if (check.state !== "waiting" && check.state !== "deciding") {
    await leave(check.id);
    return nonsense(`a new check that is already ${check.state}`) ?? DOWN;
  }
  return { kind: "created", check };
}

// unknown: the gate doesn't know the check (404 unknown_job), so it restarted or forgot it.
// unreachable: no usable answer this time; it may be a short hiccup, so nothing is decided from it.
export type Read = { kind: "check"; check: GateCheck } | { kind: "unknown" } | { kind: "unreachable" };

export async function readCheck(id: string, text: string | null, rules: string[], signal?: AbortSignal): Promise<Read> {
  const reply = await request(`/jobs/${id}`, "GET", READ_TIMEOUT_MS, undefined, signal);
  if (!reply.ok) return { kind: "unreachable" };
  if (reply.status === 404 && errorCode(reply.body) === "unknown_job") return { kind: "unknown" };
  if (reply.status !== 200) return { kind: "unreachable" };
  const check = readGateCheck(reply.body, text, rules, id);
  return check ? { kind: "check", check } : { kind: "unreachable" };
}

export type Explained =
  | { kind: "check"; check: GateCheck }
  | { kind: "unknown" }
  | { kind: "nothing_to_explain" }
  | TooManyOpen
  | { kind: "down" };

// Asks once more for the words and reasons of a partial check.
export async function explainAgain(id: string, text: string | null, rules: string[], signal?: AbortSignal): Promise<Explained> {
  const reply = await request(`/jobs/${id}/explain`, "POST", READ_TIMEOUT_MS, undefined, signal);
  if (!reply.ok) return DOWN;
  const code = errorCode(reply.body);
  if (reply.status === 404 && code === "unknown_job") return { kind: "unknown" };
  if (isTooManyOpen(reply)) return { kind: "too_many_open" };
  if (reply.status === 409 && code === "nothing_to_explain") return { kind: "nothing_to_explain" };
  if (reply.status !== 202) return DOWN;
  const check = readGateCheck(reply.body, text, rules, id);
  return check ? { kind: "check", check } : DOWN;
}

// Leaves the line, or lets the gate forget a finished check. Never throws; returns whether the gate confirmed it.
// Not tied to the caller's signal: it is often sent because the caller went away.
export async function leave(id: string): Promise<boolean> {
  try {
    const reply = await request(`/jobs/${id}`, "DELETE", READ_TIMEOUT_MS);
    return reply.ok && (reply.status === 200 || (reply.status === 404 && errorCode(reply.body) === "unknown_job"));
  } catch {
    return false;
  }
}
