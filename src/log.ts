// What may be logged about an error. No log line ever has a checked text, its rules, the words or the reasons, a
// feedback message, an email, or a key.

// The message and the code of an error, for database errors and everything unexpected. Never the error itself: pg puts
// the row's values in fields like detail and where, and printing the object prints them all.
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return "not an error object";
  // JSON.parse quotes what it couldn't read.
  const message = err instanceof SyntaxError ? err.name : err.message || err.name;
  const { code } = err as { code?: unknown };
  return typeof code === "string" ? `${message} (${code})` : message;
}

// The same, plus where it happened: for errors nobody expected. A stack also starts with the message, so only its
// "at ..." lines are used.
export function describeUnexpected(err: unknown): string {
  const where = err instanceof Error ? (err.stack ?? "").split("\n").filter((line) => /^ {4}at /.test(line)) : [];
  return [describeError(err), ...where].join("\n");
}

// For problems with the settings: once per process, without the values.
const logged = new Set<string>();
export function logOnce(message: string): void {
  if (logged.has(message)) return;
  logged.add(message);
  console.error(message);
}
