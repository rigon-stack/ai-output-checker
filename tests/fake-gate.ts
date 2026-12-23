// A fake gate for the tests: it speaks the gate's routes (gate/gate.mjs) on 127.0.0.1, records every request, and
// answers whatever the test sets. No test ever reaches the real gate.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const GATE_SECRET = "fake-gate-secret-that-is-long-enough-0123456789";
export const MODELS = { decider: "d3:4b", explainer: "gemma4:e4b" };

export type View = Record<string, unknown>;
export type Seen = { method: string; path: string; authorized: boolean; body: unknown };
// A raw answer: status, and either JSON or a raw string; headers are optional.
export type Raw = { status: number; body?: unknown; raw?: string; headers?: Record<string, string> };

// The gate's view of a check, with the fields the test doesn't care about filled in.
export function view(id: string, fields: View = {}): View {
  return {
    id,
    state: "waiting",
    place: 1,
    waitSeconds: 3,
    result: null,
    broken: null,
    details: null,
    error: null,
    models: MODELS,
    exactWords: true,
    ...fields,
  };
}

export class FakeGate {
  server!: Server;
  url = "";
  seen: Seen[] = [];
  status = { ready: true, waiting: 0, waitSeconds: 0, busy: false };
  // What each check answers, read by read: the first entry is used and removed while more than one is left.
  jobs = new Map<string, View[]>();
  // The steps the next new check goes through; empty means "waiting" for ever.
  nextSteps: View[] = [];
  // The steps after an explain again; empty means "explaining" for ever.
  afterExplain: View[] = [];
  // Answers POST /jobs with this instead (busy, down, nonsense).
  createAnswer: Raw | null = null;
  // Answers POST /jobs/:id/explain with this instead (too_many_open).
  explainAnswer: Raw | null = null;
  // Answers the next requests with these instead, in order, whatever they are.
  interrupt: Raw[] = [];

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  reset(): void {
    this.seen = [];
    this.status = { ready: true, waiting: 0, waitSeconds: 0, busy: false };
    this.jobs.clear();
    this.nextSteps = [];
    this.afterExplain = [];
    this.createAnswer = null;
    this.explainAnswer = null;
    this.interrupt = [];
  }

  // Sets what a check answers from now on.
  set(id: string, ...steps: View[]): void {
    this.jobs.set(id, steps.map((fields) => view(id, fields)));
  }

  // The gate forgot the check, as after a restart.
  forget(id: string): void {
    this.jobs.delete(id);
  }

  count(method: string, prefix: string): number {
    return this.seen.filter((s) => s.method === method && s.path.startsWith(prefix)).length;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    const path = req.url ?? "";
    const authorized = req.headers.authorization === `Bearer ${GATE_SECRET}`;
    this.seen.push({ method: req.method ?? "", path, authorized, body });
    const answer = this.answer(req.method ?? "", path, body, authorized);
    res.writeHead(answer.status, { "Content-Type": "application/json", ...answer.headers });
    res.end(answer.raw ?? JSON.stringify(answer.body ?? {}));
  }

  private answer(method: string, path: string, body: unknown, authorized: boolean): Raw {
    if (!authorized) return { status: 401, body: { error: "unauthorized" } };
    const next = this.interrupt.shift();
    if (next) return next;
    const [, first, id, last] = path.split("/");
    if (method === "GET" && first === "status") return { status: 200, body: this.status };
    if (method === "POST" && first === "jobs" && !id) {
      if (this.createAnswer) return this.createAnswer;
      if (!this.status.ready) return { status: 503, body: { error: "not_ready" } };
      if (this.status.busy) return { status: 503, body: { error: "busy", waitSeconds: this.status.waitSeconds } };
      const newId = randomUUID();
      const steps = this.nextSteps.length ? this.nextSteps : [{}];
      this.set(newId, ...steps);
      return { status: 202, body: this.jobs.get(newId)![0] };
    }
    const steps = id ? this.jobs.get(id) : undefined;
    if (!steps) return { status: 404, body: { error: "unknown_job" } };
    if (method === "GET" && !last) return { status: 200, body: steps.length > 1 ? steps.shift() : steps[0] };
    if (method === "DELETE" && !last) {
      this.jobs.delete(id!);
      return { status: 200, body: { ok: true } };
    }
    if (method === "POST" && last === "explain") {
      if (this.explainAnswer) return this.explainAnswer;
      const current = steps[0]!;
      if (current.state !== "partial") return { status: 409, body: { error: "nothing_to_explain" } };
      const explaining = { ...current, state: "explaining", error: null };
      steps.splice(0, steps.length, explaining, ...this.afterExplain.map((fields) => view(id!, fields)));
      return { status: 202, body: explaining };
    }
    return { status: 404, body: { error: "not_found" } };
  }
}
