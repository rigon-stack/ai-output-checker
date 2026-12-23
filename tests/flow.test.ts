// public/flow.js: every answer of the web routes and the case it leads to, with a clock, timers and fetch of its own.
// No DOM, no server, no database.
import { test } from "node:test";
import assert from "node:assert/strict";

const load = (file: string) => import(new URL(`../public/${file}`, import.meta.url).href);
const F = await load("flow.js");
const C = await load("cli.js");

type Any = Record<string, any>;
type Reply = { status: number; body?: Any } | "network" | "hang";
const COUNTS = { checksLeft: 15, limit: 20, resetsAt: "2026-12-24T00:00:00.000Z" };
const INPUT = { text: "Lose 10 kg now, guaranteed.", rules: ["no kg", "no guarantees"], noSave: false };
const VERDICT = { id: "a", state: "explaining", result: "flag", broken: [{ rule: 0, reason: null, words: null }] };
const DONE = { ...VERDICT, state: "done", broken: [{ rule: 0, reason: "It says kg.", words: "10 kg" }] };
const OPENROUTER_DONE = { ...DONE, id: null, model: "x" };
const waiting = (place: number, waitSeconds = 6) => ({ id: "a", state: "waiting", place, waitSeconds });
const deciding = { id: "a", state: "deciding" };
const failed = (error: string) => ({ id: "a", state: "failed", error });

class Sim {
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

  constructor() {
    this.flow = F.createFlow({
      now: () => this.now,
      setTimeout: (run: () => void, ms: number) => (this.timers.push({ id: ++this.ids, at: this.now + ms, run }), this.ids),
      clearTimeout: (id: number) => (this.timers = this.timers.filter((t) => t.id !== id)),
      fetch: (path: string, init: Any) => this.fetch(path, init),
      onCheck: (s: Any) => this.states.push(s),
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
async function sim(server: "up" | "busy" | "down" | null = "up", set: Partial<Sim> = {}, left: number | null = 15) {
  const s = new Sim();
  s.status = [server ? { status: 200, body: { server, waitSeconds: server === "busy" ? 90 : 0, checksLeft: left } } : { status: 500, body: {} }];
  Object.assign(s, set);
  await s.flow.askStatus();
  return s;
}
async function checked(set: Partial<Sim>, ms = 0, server: "up" | "busy" | "down" = "up", left: number | null = 15) {
  const s = await sim(server, set, left);
  s.flow.check(INPUT);
  await s.tick(ms);
  return s;
}
const isNotice = (s: Sim, notice: string) => assert.deepEqual([s.last.kind, s.last.notice], ["notice", notice]);
const labels = (n: Any) => n.acts.map((a: Any) => a.label);

/* ---------- before a check ---------- */

test("the button and the box follow the status", async () => {
  for (const [server, left, action, head] of [
    ["up", 15, "own", null],
    ["busy", 15, "own", null],
    ["down", 15, "or", "Our server is down, so OpenRouter will check your text."],
    ["down", 0, null, "Our server is down, and today's 20 OpenRouter checks are used up."],
    ["down", null, "or", "Our server is down, so OpenRouter will check your text."],
    [null, 15, "own", null],
  ] as const) {
    const s = await sim(server, {}, left);
    assert.equal(F.checkAction(s.flow.info()), action, `${server} ${left}`);
    assert.equal(F.banner(s.flow.info(), false)?.head ?? null, head);
  }
  const info = (await sim("down")).flow.info();
  assert.match(F.banner(info, false).body, /doesn't train on your text, but it may store it\. 15 of 20 checks left today, shared by all visitors\./);
  assert.match(F.banner(info, true).body, /may store it, even though "Don't save my text" is ticked\./);
  // Not counted: no number, and no invented one.
  assert.doesNotMatch(F.banner({ ...info, left: null }, false).body, /\d/);
});

test("the status is asked every 30 s while the server is down, and only then", async () => {
  const down = await sim("down");
  await down.tick(95_000);
  assert.equal(down.sent.length, 4);
  down.status = [{ status: 200, body: { server: "up" } }];
  await down.tick(120_000);
  assert.equal(down.sent.length, 5);
  assert.equal(down.flow.info().server, "up");
});

test("coming back after more than 30 s asks the status again, sooner it doesn't", async () => {
  const s = await sim("up");
  s.flow.hidden();
  await s.tick(29_000);
  s.flow.shown();
  await s.tick(0);
  assert.equal(s.sent.length, 1);
  s.flow.hidden();
  await s.tick(31_000);
  s.flow.shown();
  await s.tick(0);
  assert.equal(s.sent.length, 2);
});

/* ---------- starting ---------- */

test("a check sends the text, the rules, the provider and save_text", async () => {
  const s = await checked({});
  assert.deepEqual(s.starts()[0]!.body, { text: INPUT.text, rules: INPUT.rules, provider: "own", save_text: true });
  s.flow.check({ ...INPUT, noSave: true });
  await s.tick(0);
  assert.equal(s.starts()[1]!.body!.save_text, false);
});

test("200 from OpenRouter is the result at once, with its line", async () => {
  const s = await sim("down", { start: [{ status: 200, body: { ...OPENROUTER_DONE, checksLeft: 14 } }] });
  s.flow.withOpenRouter(INPUT);
  await s.tick(0);
  assert.equal(s.starts()[0]!.body!.provider, "openrouter");
  assert.equal(s.last.kind, "done");
  assert.deepEqual(F.lines(s.flow.info(), s.last), ["Checked by OpenRouter, because our server is down. 14 of 20 checks left today, shared by all visitors."]);
  assert.deepEqual(F.lines({ ...s.flow.info(), server: "busy" }, { ...s.last, noSave: true }), [
    "Checked by OpenRouter. 14 of 20 checks left today, shared by all visitors.",
    "Your text was not saved.",
  ]);
  assert.deepEqual(F.lines(s.flow.info(), { provider: "own", noSave: false }), []);
});

test("409 own_server_available: the box goes and the same check runs on our server", async () => {
  const s = await sim("down", { start: [{ status: 409, body: { error: "own_server_available" } }, { status: 202, body: waiting(1) }] });
  s.flow.withOpenRouter({ ...INPUT, noSave: true });
  await s.tick(0);
  assert.equal(s.flow.info().server, "up");
  assert.deepEqual(s.starts().map((x) => [x.body!.provider, x.body!.text, x.body!.save_text]), [["openrouter", INPUT.text, false], ["own", INPUT.text, false]]);
  assert.equal(s.last.kind, "checking");
});

test("503 server_down: nothing starts by itself, the box appears and the button changes", async () => {
  const s = await checked({ start: [{ status: 503, body: { error: "server_down" } }] }, 0);
  assert.equal(s.last.kind, "notSent");
  assert.equal(F.checkAction(s.flow.info()), "or");
  assert.ok(F.banner(s.flow.info(), false));
  s.status = [{ status: 200, body: { server: "down" } }];
  await s.tick(120_000);
  assert.equal(s.starts().length, 1);
});

test("503 busy: a time rounded up to a full minute, and OpenRouter only while it has checks left", async () => {
  const s = await checked({ start: [{ status: 503, body: { error: "busy", waitSeconds: 61 } }] });
  isNotice(s, "long");
  const at = new Date(Date.parse("2026-12-23T10:02:00Z")).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  assert.equal(s.notice().body, `Try again around ${at}. Your text and rules stay here.`);
  assert.deepEqual(labels(s.notice()), ["Try again", "Check with OpenRouter"]);
  assert.match(s.notice().note, /it doesn't train on your text, but it may store it\. 15 of 20/);
  const used = await checked({ start: [{ status: 503, body: { error: "busy", waitSeconds: 61, checksLeft: 0 } }] });
  assert.deepEqual(labels(used.notice()), ["Try again"]);
  assert.match(used.notice().body, /OpenRouter's 20 checks for today are used up too, so it can't step in\./);
  // Exactly on the minute stays there.
  assert.equal(F.clockAfter(Date.parse("2026-12-23T10:00:00Z"), 60), F.clockAfter(Date.parse("2026-12-23T10:00:30Z"), 30));
});

test("the other answers to a start", async () => {
  for (const [status, body, notice] of [
    [429, { error: "too_many_checks", retryAfterSeconds: 9 }, "fast"],
    [429, { error: "too_many_open" }, "open"],
    [500, { error: "Internal server error" }, "ours"],
    [404, {}, "ours"],
    [418, { error: "what" }, "ours"],
  ] as const) {
    isNotice(await checked({ start: [{ status, body }] }), notice);
  }
  isNotice(await checked({ start: ["network"] }), "offline");
  // No answer from our own app is not the visitor's connection.
  isNotice(await checked({ start: ["hang"] }, 31_000), "ours");
});

test("400 and 413 go beside the field", async () => {
  for (const [status, message, field] of [[400, "text must not be empty", "text"], [413, "rules must have at most 8 entries", "rules"]] as const) {
    const s = await checked({ start: [{ status, body: { error: "invalid_input", message } }] });
    assert.deepEqual(s.last, { kind: "invalid", message, field });
  }
});

test("OpenRouter's daily limit: by how our server is, and never sent again to OpenRouter", async () => {
  for (const error of ["daily_limit_reached", "key_daily_limit_reached"]) {
    const limit = { status: 429, body: { error, checksLeft: 0 } };
    for (const server of ["busy", "down", "up"] as const) {
      const s = await sim(server === "up" ? "down" : server, { start: [limit, { status: 202, body: waiting(1) }] });
      s.status = [{ status: 200, body: { server, checksLeft: 0, waitSeconds: 90 } }];
      s.flow.withOpenRouter(INPUT);
      await s.tick(0);
      if (server === "busy") { isNotice(s, "long"); assert.match(s.notice().body, /^Try again around \d\d:\d\d.*used up too/); }
      if (server === "down") { assert.equal(s.last.kind, "notSent"); assert.equal(F.checkAction(s.flow.info()), null); }
      assert.deepEqual(s.starts().map((x) => x.body!.provider), server === "up" ? ["openrouter", "own"] : ["openrouter"]);
    }
  }
});

test("OpenRouter fails: the text says our server is down only when it is", async () => {
  for (const reply of [{ status: 502, body: { error: "The checking model failed" } }, { status: 503, body: { error: "model_unavailable" } }]) {
    const down = await sim("down", { start: [reply] });
    down.flow.withOpenRouter(INPUT);
    await down.tick(0);
    isNotice(down, "orfail");
    assert.match(down.notice().body, /^Our server is down too, so there's no answer right now\./);
    // Trying again would go to OpenRouter again, so the button says so, with the note.
    assert.deepEqual(down.notice().acts, [{ label: "Check with OpenRouter", act: "or" }]);
    assert.match(down.notice().note, /may store it/);
    const busy = await sim("busy", { start: [reply] });
    busy.flow.withOpenRouter(INPUT);
    await busy.tick(0);
    assert.equal(busy.notice().body, "It didn't give an answer. Your text and rules are still here. Try again in a few minutes.");
    assert.deepEqual(busy.notice().acts, [{ label: "Try again", act: "own" }]);
  }
  const slow = await sim("down", { start: ["hang"] });
  slow.flow.withOpenRouter(INPUT);
  await slow.tick(9_000);
  assert.deepEqual(slow.last, { kind: "checking", provider: "openrouter", slow: true });
  await slow.tick(52_000);
  isNotice(slow, "orfail");
});

/* ---------- following ---------- */

test("in line: the real place and seconds follow the answers, one read a second", async () => {
  const s = await checked({ start: [{ status: 202, body: waiting(3, 12) }], read: [{ status: 200, body: waiting(2, 6) }, { status: 200, body: waiting(1) }, { status: 200, body: deciding }] });
  assert.deepEqual(s.last, { kind: "line", place: 3, waitSeconds: 12 });
  assert.equal(F.notice("line", s.last, s.flow.info()).head, "You're number 3 in line");
  await s.tick(1_000);
  assert.deepEqual(s.last, { kind: "line", place: 2, waitSeconds: 6 });
  await s.tick(1_000);
  assert.deepEqual(s.last, { kind: "checking", provider: "own", slow: false });
  await s.tick(3_000);
  assert.equal(s.reads().length, 5);
});

test("one read at a time, even when an answer takes long", async () => {
  const s = await checked({ read: ["hang", { status: 200, body: deciding }] }, 9_000);
  assert.equal(s.reads().length, 1);
  await s.tick(20_000);
  assert.equal(s.mostOpen, 1);
});

test("leaving the line sends DELETE and says so", async () => {
  const s = await checked({ start: [{ status: 202, body: waiting(3) }], read: [{ status: 200, body: waiting(3) }] }, 2_500);
  s.flow.leave();
  await s.tick(5_000);
  assert.equal(s.deletes().length, 1);
  isNotice(s, "left");
  assert.equal(s.reads().length, 2);
});

test("still checking: after 8 s in deciding, not before", async () => {
  const s = await checked({ read: [{ status: 200, body: waiting(1) }, { status: 200, body: deciding }] }, 9_500);
  assert.equal(s.last.slow, false);
  await s.tick(1_000);
  assert.equal(s.last.slow, true);
});

test("pass or flag first, then the reasons", async () => {
  const s = await checked({ read: [{ status: 200, body: VERDICT }, { status: 200, body: DONE }] }, 1_000);
  assert.equal(s.last.kind, "reasons");
  await s.tick(1_000);
  assert.equal(s.last.kind, "done");
  await s.tick(10_000);
  assert.equal(s.reads().length, 2);
});

test("failed checks", async () => {
  for (const [error, notice] of [["too_long", "toolong"], ["server_stopped", "stopped"], ["model_error", "ours"], ["something_new", "ours"]] as const) {
    isNotice(await checked({ read: [{ status: 200, body: failed(error) }] }, 1_000), notice);
  }
  const s = await checked({ read: [{ status: 200, body: failed("server_stopped") }] }, 1_000);
  assert.deepEqual(labels(s.notice()), ["Check with OpenRouter", "Try again"]);
  const used = await checked({ read: [{ status: 200, body: { ...failed("server_stopped"), checksLeft: 0 } }] }, 1_000);
  assert.deepEqual(labels(used.notice()), ["Try again"]);
  isNotice(await checked({ read: [{ status: 200, body: { id: "a", state: "new" } }] }, 1_000), "ours");
});

test("a check that is gone: lost place after 30 s without an answer, otherwise our server stopped", async () => {
  for (const reply of [{ status: 404, body: { error: "unknown_check" } }, { status: 200, body: failed("server_stopped") }, { status: 200, body: failed("left") }, { status: 200, body: failed("check_expired") }] as Reply[]) {
    const s = await checked({ read: [{ status: 200, body: waiting(2) }] }, 1_000);
    s.read = [reply];
    // A sleeping page: the clock goes on, the timers don't.
    s.flow.hidden();
    s.now += 30_000;
    s.flow.shown();
    await s.tick(0);
    isNotice(s, "lost");
    assert.deepEqual(labels(s.notice()), ["Check again"]);
  }
  isNotice(await checked({ read: [{ status: 404, body: { error: "unknown_check" } }] }, 1_000), "stopped");
});

test("becoming visible asks at once and gives up a read that hangs", async () => {
  const s = await checked({ read: ["hang", { status: 200, body: DONE }] }, 1_500);
  assert.equal(s.reads().length, 1);
  s.flow.hidden();
  s.flow.shown();
  await s.tick(0);
  assert.equal(s.reads().length, 2);
  assert.equal(s.last.kind, "done");
});

test("network errors: two are forgiven, three in a row are Offline", async () => {
  const ok: Reply = { status: 200, body: deciding };
  const s = await checked({ read: ["network", "network", ok, "network", "network", ok] }, 6_000);
  assert.equal(s.last.kind, "checking");
  isNotice(await checked({ read: ["network"] }, 3_000), "offline");
});

test("server_unreachable: asked again for 20 s, then our server stopped", async () => {
  const gone: Reply = { status: 503, body: { error: "server_unreachable" } };
  const s = await checked({ read: [gone] }, 20_000);
  assert.equal(s.last.kind, "checking");
  await s.tick(1_500);
  isNotice(s, "stopped");
  const back = await checked({ read: [...Array(10).fill(gone), { status: 200, body: DONE }] }, 12_000);
  assert.equal(back.last.kind, "done");
});

/* ---------- pass or flag is never taken away ---------- */

test("once pass or flag shows, every later problem ends in Reasons-Missing", async () => {
  const bad: [string, Reply][] = [
    ["partial", { status: 200, body: { ...VERDICT, state: "partial" } }],
    ["network", "network"],
    ["unreachable", { status: 503, body: { error: "server_unreachable" } }],
    ["gone", { status: 404, body: { error: "unknown_check" } }],
    ...["too_long", "server_stopped", "model_error", "check_expired", "left"].map((e): [string, Reply] => [e, { status: 200, body: failed(e) }]),
    ["500", { status: 500, body: {} }],
    ["nonsense", { status: 200, body: { state: "?" } }],
  ];
  for (const [name, reply] of bad) {
    const s = await checked({ read: [{ status: 200, body: VERDICT }, reply] }, 40_000);
    assert.equal(s.last.kind, "missing", name);
    assert.deepEqual(s.last.ref.body.broken, VERDICT.broken, name);
    assert.ok(!s.states.some((x) => x.kind === "notice"), name);
  }
});

const PARTIAL: Reply = { status: 200, body: { ...VERDICT, state: "partial" } };
test("Try again for the reasons: back to Reasons-Coming, then done", async () => {
  const s = await checked({ read: [PARTIAL, { status: 200, body: DONE }] }, 1_000);
  s.flow.explainAgain(s.last.ref, false);
  assert.equal(s.last.kind, "reasons");
  await s.tick(1_000);
  assert.equal(s.last.kind, "done");
  assert.equal(s.starts().length, 1);
});

test("Try again for the reasons: 429, 503 and 500 keep the answer", async () => {
  for (const [reply, open] of [[{ status: 429, body: { error: "too_many_open" } }, true], [{ status: 503, body: { error: "server_down" } }, false], [{ status: 500, body: {} }, false], ["network", false]] as [Reply, boolean][]) {
    const s = await checked({ read: [PARTIAL], explain: [reply] }, 1_000);
    s.flow.explainAgain(s.last.ref, false);
    await s.tick(0);
    assert.deepEqual([s.last.kind, s.last.open], ["missing", open]);
  }
  assert.equal(F.TEXT.missedOpen, "Another check from your connection is still running. Try again when it's done.");
  const other = await checked({ read: [PARTIAL, { status: 200, body: DONE }], explain: [{ status: 409, body: { error: "nothing_to_explain" } }] }, 1_000);
  other.flow.explainAgain(other.last.ref, false);
  await other.tick(0);
  assert.equal(other.last.kind, "done");
});

test("Try again for the reasons: on 410 the whole check starts again, still not saved, and keeps the old answer if that fails", async () => {
  const s = await checked({ read: [PARTIAL], explain: [{ status: 410, body: { error: "check_expired" } }] });
  s.flow.check({ ...INPUT, noSave: true });
  await s.tick(1_000);
  s.start = [{ status: 503, body: { error: "busy", waitSeconds: 60 } }];
  s.flow.explainAgain(s.last.ref, false);
  await s.tick(0);
  const again = s.starts().at(-1)!;
  assert.deepEqual([s.starts().length, again.body!.provider, again.body!.save_text], [3, "own", false]);
  assert.equal(s.last.kind, "missing");
});

/* ---------- leaving, late answers ---------- */

test("leaving the page sends DELETE with keepalive while waiting or deciding, not after pass or flag", async () => {
  for (const [body, sends] of [[waiting(3), 1], [deciding, 1], [VERDICT, 0], [DONE, 0]] as const) {
    const s = await checked({ read: [{ status: 200, body }] }, 1_000);
    s.flow.pageLeaves();
    await s.settle();
    assert.deepEqual(s.deletes().map((d) => d.keepalive), Array(sends).fill(true), String((body as Any).state));
  }
});

test("a late answer of an old check never changes the page", async () => {
  const s = await sim("up");
  let release!: (r: Any) => void;
  const real = s.fetch.bind(s);
  let first = true;
  s.fetch = (path, init) => (first && init.method === "POST" ? ((first = false), new Promise((r) => (release = r))) : real(path, init));
  s.flow.check(INPUT);
  await s.settle();
  s.read = [{ status: 200, body: DONE }];
  s.flow.check({ ...INPUT, text: "Another text" });
  await s.tick(1_000);
  assert.equal(s.last.text, "Another text");
  const states = s.states.length;
  release({ status: 202, text: async () => JSON.stringify({ ...waiting(4), id: "old" }) });
  await s.tick(5_000);
  assert.equal(s.states.length, states);
  // And our server doesn't go on with it for nobody.
  assert.deepEqual(s.deletes().map((d) => d.path), ["/web/checks/old"]);
});

test("a new start first ends an earlier check that may still run", async () => {
  const s = await checked({ read: ["network"] }, 3_000);
  isNotice(s, "offline");
  s.read = [{ status: 200, body: DONE }];
  s.flow.check(INPUT);
  await s.tick(0);
  assert.deepEqual(s.sent.slice(-2).map((x) => x.method), ["DELETE", "POST"]);
});

test("checksLeft comes from every answer, and an old status never overwrites it", async () => {
  const s = await checked({ read: [{ status: 200, body: { ...deciding, checksLeft: 3 } }] }, 1_000);
  assert.equal(s.flow.info().left, 3);
  const slow = await sim("down");
  let release!: (r: Any) => void;
  const real = slow.fetch.bind(slow);
  slow.fetch = (path, init) => (path === "/web/status" ? new Promise((r) => (release = r)) : real(path, init));
  slow.flow.askStatus();
  await slow.settle();
  slow.start = [{ status: 200, body: { ...OPENROUTER_DONE, checksLeft: 2 } }];
  slow.flow.withOpenRouter(INPUT);
  await slow.settle();
  release({ status: 200, text: async () => JSON.stringify({ server: "up", ...COUNTS }) });
  await slow.settle();
  assert.deepEqual([slow.flow.info().left, slow.flow.info().server], [2, "down"]);
});

/* ---------- OpenRouter only after its name was clicked ---------- */

test("no answer whatsoever makes check() send anything to OpenRouter", async () => {
  const replies: Reply[] = ["network", "hang", ...[200, 202, 400, 404, 409, 410, 413, 429, 500, 502, 503].flatMap((status) =>
    ["own_server_available", "server_down", "busy", "too_many_open", "too_many_checks", "daily_limit_reached", "model_unavailable"].map((error): Reply => ({ status, body: { error, waitSeconds: 5, ...deciding } })))];
  for (const reply of replies) {
    for (const server of ["up", "down"] as const) {
      const s = await checked({ start: [reply], read: [reply], explain: [reply] }, 0, server);
      await s.tick(70_000);
      if (s.last.ref) s.flow.explainAgain(s.last.ref, false);
      s.flow.hidden();
      await s.tick(40_000);
      s.flow.shown();
      await s.tick(5_000);
      assert.ok(s.starts().every((x) => x.body!.provider === "own"), JSON.stringify(reply));
    }
  }
});

test("while our server is up, --openrouter and the OpenRouter button use our server", async () => {
  const s = await sim("up");
  s.flow.withOpenRouter(INPUT);
  await s.tick(0);
  assert.equal(s.starts()[0]!.body!.provider, "own");
});

test("only a button named OpenRouter sends there, and its note says what OpenRouter does", async () => {
  const infos = ["up", "busy", "down", null].flatMap((server) => [15, 0, null].map((left) => ({ server, left, limit: 20, resetsAt: COUNTS.resetsAt })));
  for (const info of infos) for (const kind of ["line", "long", "stopped", "toolong", "orfail", "offline", "ours", "fast", "open", "lost", "left"]) for (const via of [true, false]) for (const noSave of [true, false]) {
    const n = F.notice(kind, { via, place: 2, waitSeconds: 5 }, info, noSave);
    for (const a of n.acts) assert.equal(a.act === "or", a.label === "Check with OpenRouter", `${kind} ${a.label}`);
    const offers = n.acts.some((a: Any) => a.act === "or");
    assert.equal(!!n.note, offers, kind);
    if (offers) { assert.match(n.note, noSave ? /may store it, even though/ : /doesn't train on your text, but it may store it\./); assert.notEqual(info.left, 0); }
  }
});

test("a button that changes between our server and OpenRouter ignores clicks for a second", () => {
  let now = 0;
  const g = F.createGuard(() => now);
  g.show("check", "own");
  assert.equal(g.ready("check", "own"), true);
  now = 5_000;
  g.show("check", "or");
  now = 5_999;
  assert.equal(g.ready("check", "or"), false);
  assert.equal(g.ready("check", "own"), false);
  g.show("check", "or");
  now = 6_000;
  assert.equal(g.ready("check", "or"), true);
  g.show("check", "own");
  assert.equal(g.ready("check", "own"), false);
  // Newly there.
  g.show("notice0", "or");
  assert.equal(g.ready("notice0", "or"), false);
  // "Leave the line" becomes "Check": a double click must not start it again.
  g.show("notice1", "leave");
  g.show("notice1", "own");
  assert.equal(g.ready("notice1", "own"), false);
});

/* ---------- the form, the result, the feedback, the command line ---------- */

test("characters and rules left", () => {
  assert.deepEqual(F.textCount("a".repeat(1_999)), { over: false, text: "1 character left" });
  assert.deepEqual(F.textCount(" " + "😀".repeat(2_000)), { over: false, text: "0 characters left" });
  assert.deepEqual(F.textCount("a".repeat(2_001)), { over: true, text: "1 character too long" });
  assert.deepEqual([F.ruleCount(0), F.ruleCount(7), F.ruleCount(8)], ["8 rules left", "1 rule left", "0 rules left"]);
});

test("a rule that is typed but not added counts for a check, on our server and with OpenRouter", async () => {
  const form = { text: " Lose 10 kg now, guaranteed. ", rules: ["no kg"], draft: "  no guarantees " };
  const read = F.readForm(form);
  assert.deepEqual(read, { text: "Lose 10 kg now, guaranteed.", rules: ["no kg", "no guarantees"], draft: "", textMsg: null, ruleMsg: null, field: null });
  assert.deepEqual(form.rules, ["no kg"]);
  for (const [way, provider] of [["check", "own"], ["withOpenRouter", "openrouter"]] as const) {
    const s = new Sim();
    s.flow[way]({ text: read.text, rules: read.rules, noSave: false });
    await s.tick(0);
    const post = s.sent.find((r) => r.method === "POST");
    assert.deepEqual([post?.body?.provider, post?.body?.rules], [provider, ["no kg", "no guarantees"]]);
  }
  // It can be the only rule, and it moves to the list even when the text is what's missing.
  assert.deepEqual(F.readForm({ text: "a", rules: [], draft: "one" }), { text: "a", rules: ["one"], draft: "", textMsg: null, ruleMsg: null, field: null });
  assert.deepEqual(F.readForm({ text: " ", rules: [], draft: "one" }), { text: "", rules: ["one"], draft: "", textMsg: F.TEXT.needText, ruleMsg: null, field: "text" });
});

test("a typed rule over 500 characters stops the check and stays in the field", () => {
  const long = "😀".repeat(501), fits = "😀".repeat(500);
  assert.deepEqual(F.readForm({ text: "a", rules: ["one"], draft: long }), { text: "a", rules: ["one"], draft: long, textMsg: null, ruleMsg: F.TEXT.longRule, field: "rule" });
  assert.deepEqual(F.readForm({ text: "a", rules: ["one"], draft: ` ${fits} ` }).rules, ["one", fits]);
});

test("an empty rule field, or only spaces, changes nothing", () => {
  for (const draft of ["", "   "]) {
    assert.deepEqual(F.readForm({ text: "a", rules: ["one"], draft }), { text: "a", rules: ["one"], draft, textMsg: null, ruleMsg: null, field: null });
    assert.deepEqual(F.readForm({ text: "a", rules: [], draft }), { text: "a", rules: [], draft, textMsg: null, ruleMsg: F.TEXT.needRule, field: "rule" });
  }
});

test("a typed rule can be the 8th, never the 9th", () => {
  const seven = Array.from({ length: 7 }, (_, i) => `rule ${i}`);
  assert.deepEqual(F.addTyped({ rules: seven, draft: "last" }), { rules: [...seven, "last"], draft: "", tooLong: false });
  assert.deepEqual(F.addTyped({ rules: [...seven, "last"], draft: "more" }), { rules: [...seven, "last"], draft: "more", tooLong: false });
});

test("the result keeps every letter of the text and treats code as text", () => {
  const text = "<script>alert(1)</script> Lose 10 kg <b>now</b>";
  const r = F.resultOf(text, ["no <i>code</i>", "no kg"], { result: "flag", broken: [{ rule: 0, reason: "<img src=x>", words: "<script>alert(1)</script>" }, { rule: 1, reason: null, words: null }] });
  assert.equal(r.segs.map((s: [string, number]) => s[0]).join(""), text);
  assert.deepEqual(r.notes, [{ why: "<img src=x>", rule: "no <i>code</i>", mark: 1 }, { why: "", rule: "no kg", mark: 0 }]);
});

test("feedback: every answer", async () => {
  const send = async (reply: Reply, said: Any = {}) => {
    let body: Any = {};
    const out = await F.sendFeedback({ setTimeout: () => 0, clearTimeout: () => {}, fetch: async (_: string, init: Any) => { if (reply === "network") throw new Error(); body = JSON.parse(init.body); return { status: (reply as Any).status, text: async () => JSON.stringify((reply as Any).body ?? {}) }; } }, { message: "Hi", topic: "", email: "", ...said });
    return { out, body };
  };
  assert.deepEqual(await send({ status: 201 }, { topic: "saving", email: "a@b.co" }), { out: { sent: true }, body: { message: "Hi", topic: "saving", email: "a@b.co" } });
  assert.deepEqual((await send({ status: 201 })).body, { message: "Hi" });
  assert.match((await send({ status: 429, body: { retryAfterSeconds: 1800 } })).out.failed, /^You've sent us a few messages already\./);
  assert.match((await send({ status: 429, body: { retryAfterSeconds: 40_000 } })).out.failed, /^Your message wasn't sent\./);
  assert.deepEqual((await send({ status: 400, body: { message: "email must be an address" } })).out, { field: "email", message: "email must be an address" });
  assert.equal((await send({ status: 413, body: { message: "message is too long" } })).out.field, "message");
  for (const r of [{ status: 500 }, "network"] as Reply[]) assert.match((await send(r)).out.failed, /^Your message wasn't sent\. It's still here/);
  assert.equal(F.feedbackProblem({ message: " ", email: "" }).message, "Write a message first.");
  assert.equal(F.feedbackProblem({ message: "x", email: "a@b" }).email, "This email doesn't look right.");
});

test("the command line reads checks, options and mistakes", () => {
  const p = (line: string, ticked = false) => C.parse(line, ticked);
  assert.deepEqual(p('check "a b" --rule "no c" --rule d --no-save --openrouter'), { name: "check", text: "a b", rules: ["no c", "d"], noSave: true, openRouter: true });
  // The ticked box always counts; quoted, an option is only text.
  assert.equal(p('check "a" --rule "b"', true).noSave, true);
  assert.deepEqual(p('check "--openrouter" --rule "--no-save"'), { name: "check", text: "--openrouter", rules: ["--no-save"], noSave: false, openRouter: false });
  assert.deepEqual(p("example support"), { name: "example", key: "reply" });
  for (const [line, error] of [
    ['check "a', "Close the quote at the end."],
    ["check --rule a", "Add a text in quotes after check."],
    ['check "a"', "Add at least one rule with --rule."],
    ["example constructor", "Choose an example: healthcare, support or product."],
    ["dance", "Unknown command: dance. Type help."],
    [`check "${"a".repeat(2_012)}" --rule b`, "The text is 12 characters too long. The limit is 2,000."],
    [`check "a"${" --rule b".repeat(9)}`, "Use up to 8 rules. You have 9."],
    [`check "a" --rule "${"b".repeat(501)}"`, "Keep each rule to 500 characters or fewer."],
  ] as const) assert.equal(p(line).error, error);
  assert.ok(p(`check "${"a".repeat(2_012)}" --rule b`).shown.length < 100);
  const check = { text: 'say "hi"', rules: ['no "x"'], noSave: true, openRouter: true };
  assert.deepEqual(p(C.command(check)), { name: "check", ...check });
});
