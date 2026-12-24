// public/notes.js: which notes the page sends, and when. The checks run through the real flow.js, with a clock and
// answers of their own. No DOM, no server, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deciding, DONE, failed, INPUT, OPENROUTER_DONE, Sim, VERDICT, waiting, type Any, type Reply } from "./flow-sim.js";

const N = await import(new URL("../public/notes.js", import.meta.url).href);
const MINUTE = 60_000;
type Asked = { body: Any; init: Any };

// A page: the flow, its notes, and a server that answers page_opened with v1, v2 and so on.
class Page extends Sim {
  asked: Asked[] = [];
  visits = 0;
  isOff = false;
  view = "normal";
  answer: (body: Any) => Promise<Any> = async (body) =>
    body.note === "page_opened" ? { status: 200, json: async () => ({ visit: `v${++this.visits}` }) } : { status: 204 };
  notes: Any = N.createNotes({
    fetch: (path: string, init: Any) => {
      assert.equal(path, "/web/notes");
      const body = JSON.parse(init.body);
      this.asked.push({ body, init });
      return this.answer(body);
    },
    now: () => this.now,
    view: () => this.view,
    off: () => this.isOff,
  });
  override onCheck = (state: Any) => this.notes.check(state, this.flow.info().left);
  // As app.js does it.
  begin(openRouter = false, input: Any = INPUT, example = false) {
    this.notes.started({ openRouter, text: input.text, rules: input.rules.length, noSave: input.noSave, example });
    if (openRouter) this.flow.withOpenRouter(input);
    else this.flow.check(input);
  }
  leavePage() {
    this.flow.pageLeaves();
    this.notes.closed();
  }
  get bodies() { return this.asked.map((a) => a.body); }
  named(...names: string[]) { return this.bodies.filter((b) => names.includes(b.note)); }
  endings() { return this.named("check_finished", "check_blocked", "check_left").map(({ view, visit, ...rest }) => (assert.deepEqual([view, visit], ["normal", "v1"]), rest)); }
}
async function page(set: Partial<Page> = {}, server: "up" | "busy" | "down" = "up", left = 15) {
  const p = new Page();
  p.status = [{ status: 200, body: { server, waitSeconds: server === "busy" ? 90 : 0, checksLeft: left } }];
  Object.assign(p, set);
  p.notes.opened(false);
  await p.flow.askStatus();
  return p;
}
const ok = (body: Any): Reply => ({ status: 200, body });
const finished = (more: Any = {}) => ({ note: "check_finished", result: "flag", provider: "own", text_from: "own", seconds: 0, line_seconds: 0, ...more });

/* ---------- one check, one ending ---------- */

test("check_started has only counts and fixed words", async () => {
  const p = await page();
  const lengths = [[280, "short"], [281, "medium"], [1000, "medium"], [1001, "long"]] as const;
  for (const [n, length] of lengths) {
    // Characters are counted as the API counts them, so an emoji is one.
    p.begin(false, { text: "😀".repeat(n), rules: ["a", "b", "c"], noSave: true }, n === 280);
    await p.settle();
    assert.deepEqual(p.bodies.at(-1), { note: "check_started", provider: "own", rules: 3, length, text_from: n === 280 ? "example" : "own", save_text: false, view: "normal", visit: "v1" });
  }
});

// What the server answers, and the one ending that must come out of it.
const ENDINGS: [string, Partial<Page>, Any, { server?: "up" | "busy" | "down"; left?: number; openRouter?: boolean; ms?: number }?][] = [
  ["flag, then the reasons", { read: [ok(deciding), ok(VERDICT), ok(DONE)] }, finished({ seconds: 2 })],
  ["flag, then missing reasons", { read: [ok(VERDICT), ok({ ...VERDICT, state: "partial" })] }, finished({ seconds: 1 })],
  ["pass at once", { read: [ok({ ...DONE, result: "pass", broken: [] })] }, finished({ result: "pass", seconds: 1 })],
  ["time in the line", { start: [{ status: 202, body: waiting(3) }], read: [ok(waiting(3)), ok(waiting(2)), ok(waiting(1)), ok(deciding), ok(DONE)] }, finished({ seconds: 5, line_seconds: 3 })],
  ["our server stops", { read: [ok(failed("server_stopped"))] }, finished({ result: "error", problem: "stopped", seconds: 1 })],
  ["too long", { read: [ok(failed("too_long"))] }, finished({ result: "error", problem: "too_long", seconds: 1 })],
  ["a problem on our side", { start: [{ status: 500, body: {} }] }, finished({ result: "error", problem: "ours" })],
  ["offline", { start: ["network"] }, finished({ result: "error", problem: "offline" })],
  ["refused as invalid", { start: [{ status: 400, body: { error: "invalid_input", message: "text is wrong" } }] }, finished({ result: "error", problem: "ours" })],
  ["OpenRouter answers", { start: [ok(OPENROUTER_DONE)] }, finished({ provider: "openrouter" }), { server: "busy", openRouter: true }],
  ["OpenRouter fails", { start: [{ status: 502, body: {} }] }, finished({ provider: "openrouter", result: "error", problem: "openrouter_failed" }), { server: "down", openRouter: true }],
  ["too many checks", { start: [{ status: 429, body: { error: "too_many_checks" } }] }, { note: "check_blocked", reason: "too_many_checks" }],
  ["another one is open", { start: [{ status: 429, body: { error: "too_many_open" } }] }, { note: "check_blocked", reason: "already_running" }],
  ["busy", { start: [{ status: 503, body: { error: "busy", waitSeconds: 90 } }] }, { note: "check_blocked", reason: "busy" }],
  ["busy, with no OpenRouter checks left either", { start: [{ status: 503, body: { error: "busy", waitSeconds: 90, checksLeft: 0 } }] }, { note: "check_blocked", reason: "busy" }],
  ["our server is down", { start: [{ status: 503, body: { error: "server_down" } }] }, { note: "check_blocked", reason: "server_down" }],
  ["down, and no OpenRouter checks left", { start: [{ status: 503, body: { error: "server_down", checksLeft: 0 } }] }, { note: "check_blocked", reason: "backup_used_up" }],
  ["the backup is used up while down", { start: [{ status: 429, body: { error: "daily_limit_reached", checksLeft: 0 } }] }, { note: "check_blocked", reason: "backup_used_up" }, { server: "down", openRouter: true }],
  ["the backup is used up while busy", { start: [{ status: 429, body: { error: "daily_limit_reached", checksLeft: 0 } }] }, { note: "check_blocked", reason: "backup_used_up" }, { server: "busy", openRouter: true }],
  ["our server takes over a check for OpenRouter", { start: [{ status: 409, body: { error: "own_server_available" } }, { status: 202, body: deciding }], read: [ok(DONE)] }, finished({ provider: "own", seconds: 1 }), { server: "busy", openRouter: true }],
];
for (const [name, set, ending, { server = "up", left = 15, openRouter = false, ms = 60_000 } = {}] of ENDINGS) {
  test(`one ending: ${name}`, async () => {
    const p = await page(set, server, left);
    p.begin(openRouter);
    await p.tick(ms);
    // What comes later changes nothing.
    p.notes.closed();
    await p.settle();
    assert.deepEqual(p.endings(), [ending]);
    assert.equal(p.named("check_started").length, 1);
  });
}

test("one ending: left the line", async () => {
  const p = await page({ start: [{ status: 202, body: waiting(4) }], read: [ok(waiting(4))] });
  p.begin();
  await p.tick(3_500);
  p.flow.leave();
  p.leavePage();
  await p.tick(60_000);
  assert.deepEqual(p.endings(), [{ note: "check_left", how: "button", during: "line", seconds: 4 }]);
});

test("one ending: lost the place in line", async () => {
  const p = await page({ start: [{ status: 202, body: waiting(4) }], read: [ok(waiting(4)), { status: 404 }] });
  p.begin();
  await p.tick(1_500);
  // The phone slept: the timers stood still, and the gate forgot the check.
  p.now += 2 * MINUTE;
  p.flow.shown();
  await p.tick(5_000);
  assert.deepEqual(p.endings(), [{ note: "check_left", how: "lost_place", during: "line", seconds: 122 }]);
});

test("one ending: closed during a check, also when the page is brought back and the answer still comes", async () => {
  const p = await page({ read: [ok(deciding), ok(deciding), ok(VERDICT), ok(DONE)] });
  p.begin();
  await p.tick(1_500);
  p.leavePage();
  p.notes.hidden();
  await p.tick(1_000);
  p.flow.shown();
  p.notes.shown();
  await p.tick(10_000);
  assert.equal(p.last.kind, "done");
  assert.deepEqual(p.endings(), [{ note: "check_left", how: "closed", during: "checking", seconds: 2 }]);
  // Without a check, closing the page is no ending.
  p.leavePage();
  assert.equal(p.endings().length, 1);
});

test("asking only for the reasons again sends nothing, also when the whole check runs again for it", async () => {
  const p = await page({ read: [ok({ ...VERDICT, state: "partial" })], explain: [{ status: 410, body: { error: "check_expired" } }] });
  p.begin();
  await p.tick(2_000);
  const before = p.asked.length;
  p.read = [ok(DONE)];
  p.start = [{ status: 202, body: deciding }];
  p.flow.explainAgain(p.last.ref, false);
  await p.tick(10_000);
  assert.deepEqual([p.last.kind, p.starts().length, p.asked.length], ["done", 2, before]);
});

/* ---------- one visit ---------- */

test("notes made before the visit id wait, at most 20, and every note goes out with keepalive", async () => {
  const p = new Page();
  let arrive = () => {};
  const answer = p.answer;
  p.answer = (body) => (body.note === "page_opened" ? new Promise((r) => (arrive = () => r(answer(body)))) : answer(body));
  p.notes.opened(false, { referrer: "a.example", utm_source: "hn" });
  p.view = "cli";
  for (let i = 0; i < 25; i++) p.notes.example("support");
  await p.settle();
  assert.deepEqual(p.bodies, [{ note: "page_opened", view: "normal", referrer: "a.example", utm_source: "hn" }]);
  arrive();
  await p.settle();
  assert.equal(p.asked.length, 21);
  assert.ok(p.bodies.slice(1).every((b) => JSON.stringify(b) === '{"note":"example_opened","example":"support","view":"cli","visit":"v1"}'));
  assert.ok(p.asked.every(({ init }) => init.keepalive === true && init.method === "POST"));
});

test("page_opened fails: the waiting notes are dropped, and nothing is sent for this visit", async () => {
  const failures: ((body: Any) => Promise<Any>)[] = [
    async () => { throw new TypeError("offline"); },
    async () => ({ status: 500 }),
    async () => ({ status: 204 }),
    async () => ({ status: 200, json: async () => { throw new SyntaxError("x"); } }),
    async () => ({ status: 200, json: async () => null }),
    () => { throw new Error("no fetch"); },
  ];
  for (const answer of failures) {
    const p = await page({ answer });
    p.notes.copied();
    await p.settle();
    p.notes.copied();
    p.begin();
    await p.tick(5_000);
    assert.deepEqual(p.bodies.map((b) => b.note), ["page_opened"]);
    // The check itself never notices.
    assert.equal(p.last.kind, "checking");
  }
});

test("page_left: the time the page was visible so far, at most 10 times", async () => {
  const p = await page();
  for (let i = 0; i < 12; i++) {
    p.now += 3_000;
    p.notes.hidden();
    p.notes.hidden();
    p.now += 5_000;
    p.notes.shown();
    p.notes.shown();
  }
  await p.settle();
  assert.deepEqual(p.named("page_left").map((b) => b.seconds), [3, 6, 9, 12, 15, 18, 21, 24, 27, 30]);
  assert.equal(p.named("page_opened").length, 1);
});

test("back after more than 30 minutes: a new visit, which didn't come from the first link", async () => {
  const p = new Page();
  p.notes.opened(false, { referrer: "a.example" });
  await p.settle();
  p.notes.hidden();
  p.now += 30 * MINUTE;
  p.notes.shown();
  p.notes.hidden();
  p.now += 30 * MINUTE + 1;
  p.notes.shown();
  p.notes.shown();
  await p.settle();
  p.now += 2_000;
  p.notes.hidden();
  assert.deepEqual(p.named("page_opened").map((b) => b.referrer), ["a.example", undefined]);
  assert.deepEqual([p.bodies.at(-1)!.visit, p.bodies.at(-1)!.seconds], ["v2", 2]);
});

test("back after more than 30 minutes with a check still running: the old visit until it has ended", async () => {
  const p = await page({ read: [ok(deciding)] });
  p.begin();
  await p.tick(1_000);
  p.notes.hidden();
  await p.tick(31 * MINUTE);
  p.notes.shown();
  p.notes.example("support");
  await p.settle();
  assert.equal(p.named("page_opened").length, 1);
  p.read = [ok(DONE)];
  await p.tick(2_000);
  p.notes.copied();
  assert.deepEqual(p.bodies.slice(-4).map((b) => [b.note, b.visit]), [["example_opened", "v1"], ["check_finished", "v1"], ["page_opened", undefined], ["code_copied", "v2"]]);
});

/* ---------- where a visitor came from ---------- */

test("only the host of the page before, and only utm values that look like one", () => {
  const here = { hostname: "ai-output-checker.vercel.app", search: "?utm_source=hn&utm_medium=a%20b&utm_campaign=" + "x".repeat(41) + "&q=secret" };
  assert.deepEqual(N.arrivedFrom("https://user:pw@news.example.com:8443/secret?q=secret#secret", here), { referrer: "news.example.com", utm_source: "hn" });
  for (const none of ["", "nonsense", "https://ai-output-checker.vercel.app/privacy", "about:blank", `https://${"a.".repeat(50)}example/`]) {
    assert.deepEqual(N.arrivedFrom(none, { ...here, search: "" }), {}, none);
  }
});

/* ---------- not being counted ---------- */

function browser(address: string, store: Map<string, string> | null = new Map()) {
  const url = new URL(address, "https://a.example");
  const replaced: string[] = [];
  const sw = N.createSwitch({
    location: url,
    history: { state: null, replaceState: (_: unknown, __: string, to: string) => replaced.push(to) },
    storage: () => {
      if (!store) throw new Error("blocked");
      return { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) };
    },
  });
  return { sw, replaced, store };
}

test("count=off and count=on: saved, and only that parameter leaves the address", () => {
  for (const [address, off, clean] of [
    ["/?count=off", true, "/"],
    ["/?a=1%20b+c&count=off&utm_source=x&discount=off#feedback", true, "/?a=1%20b+c&utm_source=x&discount=off#feedback"],
    ["/?count=on&b", false, "/?b"],
  ] as const) {
    const { sw, replaced, store } = browser(address, new Map([["aoc-count", "off"], ["aoc-theme", "dark"]]));
    assert.deepEqual([sw.off(), replaced, store!.get("aoc-count"), store!.get("aoc-theme")], [off, [clean], off ? "off" : undefined, "dark"], address);
  }
  for (const address of ["/", "/?count=5", "/?discount=off"]) {
    const { sw, replaced } = browser(address);
    assert.deepEqual([sw.off(), replaced], [false, []], address);
  }
  // Another tab, or the next visit.
  const { sw, store } = browser("/", new Map([["aoc-count", "off"]]));
  assert.equal(sw.off(), true);
  sw.on();
  assert.deepEqual([sw.off(), store!.size], [false, 0]);
});

test("with localStorage blocked, count=off holds until the page is closed", () => {
  const { sw } = browser("/?count=off", null);
  assert.equal(sw.off(), true);
  sw.on();
  assert.equal(sw.off(), false);
  assert.equal(browser("/", null).sw.off(), false);
});

test("not counted: no request at all; counted again: a new visit", async () => {
  const p = await page({ isOff: true, read: [ok(deciding)] });
  p.notes.example("support");
  p.notes.copied();
  p.begin();
  await p.tick(2_000);
  p.notes.hidden();
  p.now += 60 * MINUTE;
  p.notes.shown();
  p.begin();
  await p.settle();
  assert.equal(p.asked.length, 0);
  // Switched on in the middle of a check: it never had a start, so it gets no ending.
  p.isOff = false;
  p.notes.opened(false);
  p.read = [ok(DONE)];
  await p.tick(5_000);
  p.notes.copied();
  assert.deepEqual(p.bodies.map((b) => b.note), ["page_opened", "code_copied"]);
  // Switched off in another tab.
  p.isOff = true;
  p.notes.copied();
  assert.equal(p.asked.length, 2);
});
