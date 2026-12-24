// public/flow.js with a clock, timers and fetch of its own: a test sets what the web routes answer and lets time pass.
// No DOM, no server, no database.
const F = await import(new URL("../public/flow.js", import.meta.url).href);

export type Any = Record<string, any>;
export type Reply = { status: number; body?: Any } | "network" | "hang";
export const COUNTS = { checksLeft: 15, limit: 20, resetsAt: "2026-12-24T00:00:00.000Z" };
export const INPUT = { text: "Lose 10 kg now, guaranteed.", rules: ["no kg", "no guarantees"], noSave: false };
export const VERDICT = { id: "a", state: "explaining", result: "flag", broken: [{ rule: 0, reason: null, words: null }] };
export const DONE = { ...VERDICT, state: "done", broken: [{ rule: 0, reason: "It says kg.", words: "10 kg" }] };
export const OPENROUTER_DONE = { ...DONE, id: null, model: "x" };
export const waiting = (place: number, waitSeconds = 6) => ({ id: "a", state: "waiting", place, waitSeconds });
export const deciding = { id: "a", state: "deciding" };
export const failed = (error: string) => ({ id: "a", state: "failed", error });

export class Sim {
  now = Date.parse("2026-12-23T10:00:00Z");
  timers: { id: number; at: number; run: () => void }[] = [];
  ids = 0;
  sent: { method: string; path: string; body: Any | null; keepalive: boolean; at: number }[] = [];
  states: Any[] = [];
  // Answers in order; the last one repeats.
  status: Reply[] = [{ status: 200, body: { server: "up", waitSeconds: 0 } }];
  start: Reply[] = [{ status: 202, body: waiting(1) }];
  read: Reply[] = [{ status: 200, body: deciding }];
  explain: Reply[] = [{ status: 202, body: VERDICT }];
  open = 0;
  mostOpen = 0;
  flow: Any;
  // For a test that listens too (tests/notes-page.test.ts).
  onCheck: (state: Any) => void = () => {};

  constructor() {
    this.flow = F.createFlow({
      now: () => this.now,
      setTimeout: (run: () => void, ms: number) => (this.timers.push({ id: ++this.ids, at: this.now + ms, run }), this.ids),
      clearTimeout: (id: number) => (this.timers = this.timers.filter((t) => t.id !== id)),
      fetch: (path: string, init: Any) => this.fetch(path, init),
      onCheck: (s: Any) => {
        this.states.push(s);
        this.onCheck(s);
      },
      onServer: () => {},
    });
  }
  async fetch(path: string, init: Any): Promise<Any> {
    const method = init.method as string;
    this.sent.push({ method, path, body: init.body ? JSON.parse(init.body) : null, keepalive: init.keepalive, at: this.now });
    const list = path === "/web/status" ? this.status : method === "DELETE" ? [{ status: 200, body: {} }] : path.endsWith("/explain") ? this.explain : method === "POST" ? this.start : this.read;
    const reply = (list.length > 1 ? list.shift() : list[0]) as Reply;
    const isRead = method === "GET" && path !== "/web/status";
    if (isRead) this.mostOpen = Math.max(this.mostOpen, ++this.open);
    try {
      if (reply === "network") throw new TypeError("failed to fetch");
      if (reply === "hang") {
        await new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
        throw new Error("unreachable");
      }
      return { status: reply.status, text: async () => JSON.stringify({ ...COUNTS, ...reply.body }) };
    } finally {
      if (isRead) this.open--;
    }
  }
  settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  async tick(ms: number) {
    const until = this.now + ms;
    await this.settle();
    for (;;) {
      const next = this.timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.timers = this.timers.filter((t) => t !== next);
      this.now = Math.max(this.now, next.at);
      next.run();
      await this.settle();
    }
    this.now = until;
  }
  get last(): Any { return this.states.at(-1)!; }
  starts() { return this.sent.filter((s) => s.method === "POST" && s.path === "/web/checks"); }
  reads() { return this.sent.filter((s) => s.method === "GET" && s.path.startsWith("/web/checks/")); }
  deletes() { return this.sent.filter((s) => s.method === "DELETE"); }
  notice(noSave = false) { return F.notice(this.last.notice, this.last.data, this.flow.info(), noSave); }
}
export async function sim(server: "up" | "busy" | "down" | null = "up", set: Partial<Sim> = {}, left: number | null = 15) {
  const s = new Sim();
  s.status = [server ? { status: 200, body: { server, waitSeconds: server === "busy" ? 90 : 0, checksLeft: left } } : { status: 500, body: {} }];
  Object.assign(s, set);
  await s.flow.askStatus();
  return s;
}
export async function checked(set: Partial<Sim>, ms = 0, server: "up" | "busy" | "down" = "up", left: number | null = 15) {
  const s = await sim(server, set, left);
  s.flow.check(INPUT);
  await s.tick(ms);
  return s;
}
