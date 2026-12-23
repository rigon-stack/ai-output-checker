// Input limits for every route. All the numbers live here so the validation, the tests and the README agree.
// They match the gate's own limits (gate/gate.mjs), so a text we accept is never turned away there.
export const MAX_TEXT_CHARS = 2_000;
export const MIN_RULES = 1;
export const MAX_RULES = 8;
export const MAX_RULE_CHARS = 500;
// Passed to express.json(); a bigger body is rejected before it is parsed.
export const MAX_BODY_SIZE = "100kb";

// The speed limit: checks one visitor (web) or one person (API) may start in one minute. An object, not a constant,
// only so the tests that are about something else can raise it.
export const speedLimit = { perMinute: 5 };

// Feedback from the web page. Hours and days are UTC, like the daily limits.
export const MAX_MESSAGE_CHARS = 2_000;
export const MAX_EMAIL_CHARS = 254;
export const FEEDBACK_TOPICS = ["wrong_answer", "idea", "saving", "other"] as const;
export const MESSAGES_PER_HOUR = 3;
export const MESSAGES_PER_DAY = 200;
// After this many messages in a day no more single notices are sent; the daily cleanup sends one for the rest.
export const NOTICES_PER_DAY = 20;

export type CheckRequest = { text: string; rules: string[] };
// saveText false: the text, the words and the reasons are never written to the database.
export type CheckInput = CheckRequest & { saveText: boolean };

// 400 invalid_input: something is missing, empty or the wrong type.
// 413 input_too_large: everything is the right shape but too long or too many.
export type ValidationError = { status: 400 | 413; error: "invalid_input" | "input_too_large"; message: string };

const invalid = (message: string): ValidationError => ({ status: 400, error: "invalid_input", message });
const tooLarge = (message: string): ValidationError => ({ status: 413, error: "input_too_large", message });

// Postgres can't store these, so they are rejected here. With the u flag a surrogate pair counts as one
// code point, so \p{Surrogate} only matches an unpaired one.
const UNSTORABLE = /[\0\p{Surrogate}]/u;
const unstorable = (field: string) => invalid(`${field} must not contain \\u0000 or unpaired surrogate characters`);

// Counts characters as Unicode code points, so an emoji is one character, not two UTF-16 units.
export function charCount(value: string): number {
  let count = 0;
  for (const _ of value) count++;
  return count;
}

// An optional field that is true or false. Left out means the fallback; anything else (null included) is a mistake
// worth telling the caller.
export function readFlag(body: unknown, field: string, fallback: boolean): { ok: true; value: boolean } | { ok: false; error: ValidationError } {
  const value = (body as Record<string, unknown>)[field];
  if (value === undefined) return { ok: true, value: fallback };
  return typeof value === "boolean" ? { ok: true, value } : { ok: false, error: invalid(`${field} must be true or false`) };
}

// Shape problems are reported before size problems, so a request that is both malformed and too big gets 400.
export function validateCheckRequest(body: unknown): { ok: true; value: CheckRequest } | { ok: false; error: ValidationError } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, error: invalid("body must be a JSON object with text and rules") };
  }
  const { text, rules } = body as Record<string, unknown>;

  if (text === undefined) return { ok: false, error: invalid("text is required") };
  if (typeof text !== "string") return { ok: false, error: invalid("text must be a string") };
  if (text.trim() === "") return { ok: false, error: invalid("text must not be empty") };
  if (UNSTORABLE.test(text)) return { ok: false, error: unstorable("text") };

  if (rules === undefined) return { ok: false, error: invalid("rules is required") };
  if (!Array.isArray(rules)) return { ok: false, error: invalid("rules must be an array of strings") };
  if (rules.length < MIN_RULES) return { ok: false, error: invalid(`rules must contain at least ${MIN_RULES} rule`) };
  for (const [i, rule] of rules.entries()) {
    if (typeof rule !== "string") return { ok: false, error: invalid(`rules[${i}] must be a string`) };
    if (rule.trim() === "") return { ok: false, error: invalid(`rules[${i}] must not be empty`) };
    if (UNSTORABLE.test(rule)) return { ok: false, error: unstorable(`rules[${i}]`) };
  }

  if (charCount(text) > MAX_TEXT_CHARS) {
    return { ok: false, error: tooLarge(`text must be at most ${MAX_TEXT_CHARS} characters`) };
  }
  if (rules.length > MAX_RULES) {
    return { ok: false, error: tooLarge(`rules must contain at most ${MAX_RULES} rules`) };
  }
  for (const [i, rule] of (rules as string[]).entries()) {
    if (charCount(rule) > MAX_RULE_CHARS) {
      return { ok: false, error: tooLarge(`rules[${i}] must be at most ${MAX_RULE_CHARS} characters`) };
    }
  }
  return { ok: true, value: { text, rules: rules as string[] } };
}

export type FeedbackTopic = (typeof FEEDBACK_TOPICS)[number];
export type Feedback = { message: string; topic: FeedbackTopic | null; email: string | null };

// Just enough to catch a typing mistake. Only used after the length check.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// POST /web/feedback. The message is trimmed; the email is not, so a line break at its end is refused too.
export function validateFeedback(body: unknown): { ok: true; value: Feedback } | { ok: false; error: ValidationError } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, error: invalid("body must be a JSON object with message") };
  }
  const { message, topic, email } = body as Record<string, unknown>;

  if (message === undefined) return { ok: false, error: invalid("message is required") };
  if (typeof message !== "string") return { ok: false, error: invalid("message must be a string") };
  const trimmed = message.trim();
  if (trimmed === "") return { ok: false, error: invalid("message must not be empty") };
  if (UNSTORABLE.test(trimmed)) return { ok: false, error: unstorable("message") };

  if (topic !== undefined && !FEEDBACK_TOPICS.includes(topic as FeedbackTopic)) {
    return { ok: false, error: invalid(`topic must be one of ${FEEDBACK_TOPICS.join(", ")}`) };
  }

  if (email !== undefined && typeof email !== "string") return { ok: false, error: invalid("email must be a string") };
  if (email && UNSTORABLE.test(email)) return { ok: false, error: unstorable("email") };
  const longEmail = email ? charCount(email) > MAX_EMAIL_CHARS : false;
  if (email && !longEmail && !EMAIL.test(email)) {
    return { ok: false, error: invalid("email must look like name@example.com, without spaces or line breaks") };
  }

  if (charCount(trimmed) > MAX_MESSAGE_CHARS) {
    return { ok: false, error: tooLarge(`message must be at most ${MAX_MESSAGE_CHARS} characters`) };
  }
  if (longEmail) return { ok: false, error: tooLarge(`email must be at most ${MAX_EMAIL_CHARS} characters`) };
  return { ok: true, value: { message: trimmed, topic: (topic as FeedbackTopic | undefined) ?? null, email: email || null } };
}
