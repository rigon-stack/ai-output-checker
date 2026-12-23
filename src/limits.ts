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

export type CheckRequest = { text: string; rules: string[] };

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
function charCount(value: string): number {
  let count = 0;
  for (const _ of value) count++;
  return count;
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
