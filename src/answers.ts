import type { Response } from "express";

// A response to send. The routes build one, and the web routes add the checks left before sending it.
export type Answer = { status: number; headers?: Record<string, string>; body: Record<string, unknown> };

export function send(res: Response, { status, headers, body }: Answer): void {
  if (headers) res.set(headers);
  res.status(status).json(body);
}

// 429 too_many_checks, when the speed limit stopped a new check.
export function tooManyChecks(retryAfterSeconds: number): Answer {
  return {
    status: 429,
    headers: { "Retry-After": String(retryAfterSeconds) },
    body: { error: "too_many_checks", message: "Too many checks in one minute. Please wait a moment.", retryAfterSeconds },
  };
}

// 429 too_many_open, when this visitor's unfinished checks already take enough of our server's time. Not our server
// being down, so nothing goes to OpenRouter because of it.
export const tooManyOpen = (): Answer => ({
  status: 429,
  body: { error: "too_many_open", message: "You already have checks running. Please wait until one of them is done." },
});

export type OwnUnavailableError = "busy" | "server_down" | "server_stopped" | "too_long" | "model_error";

// 503 when our own server can't give an answer and nothing else was tried. busy carries the wait, also as Retry-After.
export function ownUnavailable(error: OwnUnavailableError, waitSeconds?: number): Answer {
  if (waitSeconds === undefined) return { status: 503, body: { error } };
  return { status: 503, headers: { "Retry-After": String(Math.max(1, waitSeconds)) }, body: { error, waitSeconds } };
}

export const notFound = (): Answer => ({ status: 404, body: { error: "unknown_check" } });
