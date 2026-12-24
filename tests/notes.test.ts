// POST /web/notes: what goes out to PostHog, checked as whole objects, and what never does. PostHog is always faked,
// and no test here touches the database.
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { app } from "../src/app.js";
import { pool } from "../src/db.js";
import { dailyCode, newVisit, noteTiming } from "../src/notes.js";
import { feedbackVisitorOf, personOf, visitorOf } from "../src/speed.js";

type Body = Record<string, any>;
const NOW = Date.parse("2026-12-24T10:00:00.000Z");
const HOUR = 3_600_000;
const SECRET = "zebrasecret";
const KEY = "phc_fake_key_that_must_not_leak";
const IP = "198.51.100.7";
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const realFetch = globalThis.fetch;
const realConsole = { log: console.log, warn: console.warn, error: console.error };
const saved = { ...process.env };
let server: Server;
let port = 0;
let logs: string[] = [];
const allLogs: string[] = [];
let events: Body[] = [];
const allEvents: string[] = [];
let posthog: "ok" | "refuse" | "hang" | "network" = "ok";

before(async () => {
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  for (const name of ["log", "warn", "error"] as const) {
    console[name] = (...args: unknown[]) => {
      const line = args.map((a) => (typeof a === "string" ? a : inspect(a, { depth: 10 }))).join(" ");
      logs.push(line);
      allLogs.push(line);
    };
  }
});

// Every test gets a minute of its own, so the count of the test before never matters.
let minutes = 0;
let now = NOW;
const at = (time: number) => mock.timers.setTime((now = time));
beforeEach(() => {
  Object.assign(process.env, { POSTHOG_KEY: KEY, GATE_SECRET: "a-secret-only-for-these-tests-0123456789", VERCEL: "1" });
  noteTiming.timeoutMs = 150;
  now = NOW + ++minutes * 60_000;
  mock.timers.enable({ apis: ["Date"], now });
  logs = [];
  events = [];
  posthog = "ok";
  mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(input, "https://eu.i.posthog.com/i/v0/e/");
    assert.deepEqual([init.method, init.redirect, init.headers], ["POST", "error", { "Content-Type": "application/json" }]);
    events.push(JSON.parse(String(init.body)));
    allEvents.push(String(init.body));
    if (posthog === "network") throw new TypeError(`fetch failed ${SECRET}`);
    if (posthog === "hang") return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    return new Response(`{"detail":"${SECRET}"}`, { status: posthog === "ok" ? 200 : 500 });
  });
  for (const name of ["query", "connect"] as const) mock.method(pool, name, () => assert.fail("a note used the database"));
});
afterEach(() => {
  mock.restoreAll();
  mock.timers.reset();
});
after(async () => {
  Object.assign(console, realConsole);
  Object.assign(process.env, saved);
  for (const name of ["POSTHOG_KEY", "GATE_SECRET", "VERCEL"]) if (!(name in saved)) delete process.env[name];
  await new Promise((r) => server.close(r));
  await pool.end();
});

// Not with fetch: it is faked here, and it doesn't let a test leave out the user agent.
function post(body: unknown, headers: Record<string, string | undefined> = {}): Promise<{ status: number; headers: Body; text: string; body: Body }> {
  const all = { "Content-Type": "application/json", "X-Forwarded-For": IP, "User-Agent": CHROME, "X-Vercel-IP-Country": "XK", ...headers };
  const sent = Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)) as Record<string, string>;
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/web/notes", method: "POST", headers: sent }, (res) => {
      let text = "";
      res.on("data", (part) => (text += part));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text, body: text ? JSON.parse(text) : {} }));
    });
    req.on("error", reject);
    req.end(typeof body === "string" ? body : JSON.stringify(body));
  });
}
async function eventually(check: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("never happened");
}
const quiet = () => new Promise((r) => setTimeout(r, 30));
const opened = (more: Body = {}, headers = {}) => post({ note: "page_opened", view: "normal", ...more }, headers);

// Every note, as the page sends it, with its name at PostHog and its own properties there.
const CHECKED = { result: "flag", provider: "own", text_from: "own", seconds: 12, line_seconds: 4 };
const NOTES: [string, string, Body][] = [
  ["page_left", "$pageleave", { seconds: 86_400 }],
  ["example_opened", "example_opened", { example: "support" }],
  ["check_started", "check_started", { provider: "openrouter", rules: 8, length: "long", text_from: "example", save_text: false }],
  ["check_finished", "check_finished", CHECKED],
  ["check_finished", "check_finished", { ...CHECKED, result: "error", problem: "offline" }],
  ["check_blocked", "check_blocked", { reason: "backup_used_up" }],
  ["check_left", "check_left", { how: "lost_place", during: "line", seconds: 0 }],
  ["code_copied", "code_copied", {}],
];
const common = (visit: string) => ({
  $process_person_profile: false,
  $geoip_disable: true,
  app: "ai-output-checker",
  $session_id: visit,
  $current_url: "https://ai-output-checker.vercel.app/",
  $host: "ai-output-checker.vercel.app",
  $pathname: "/",
  $device_type: "Desktop",
  $browser: "Chrome",
  $os: "Windows",
  $geoip_country_code: "XK",
  view: "normal",
});
const code = (day = "2026-12-24", address = IP, agent = CHROME) => dailyCode(address, agent, day)!;

/* ---------- what goes out ---------- */

test("page_opened answers with a visit id, and the whole event is right", async () => {
  const answer = await opened({ referrer: "News.Example.com", utm_source: "hn", utm_medium: "post_1", utm_campaign: "a.b-c" });
  assert.deepEqual([answer.status, Object.keys(answer.body), answer.headers["cache-control"]], [200, ["visit"], "no-store"]);
  await eventually(() => events.length === 1);
  const { visit } = answer.body;
  assert.deepEqual(events[0], {
    api_key: KEY,
    event: "$pageview",
    distinct_id: code(),
    timestamp: new Date(now).toISOString(),
    properties: {
      ...common(visit),
      $current_url: "https://ai-output-checker.vercel.app/?utm_source=hn&utm_medium=post_1&utm_campaign=a.b-c",
      $referrer: "news.example.com",
      $referring_domain: "news.example.com",
      utm_source: "hn",
      utm_medium: "post_1",
      utm_campaign: "a.b-c",
    },
  });
});

test("without a referrer, or from our own host, it is $direct; a bad optional value is left out", async () => {
  const bad = [
    {},
    { referrer: "ai-output-checker.vercel.app" },
    { referrer: "https://a.example/path" },
    { referrer: "a.example/path" },
    { referrer: "192.168.1.5" },
    { referrer: "localhost" },
    { referrer: `${"a".repeat(98)}.io` },
    { referrer: 5, utm_source: ["a"], utm_medium: null },
    { utm_source: "a b", utm_medium: "x".repeat(41), utm_campaign: "me@example.org" },
  ];
  for (const more of bad) assert.equal((await opened(more)).status, 200);
  await eventually(() => events.length === bad.length);
  for (const { properties } of events) {
    assert.deepEqual(properties, { ...common(properties.$session_id), $referrer: "$direct", $referring_domain: "$direct" });
  }
});

test("every other note: 204, and the whole event is right", async () => {
  const visit = newVisit(now);
  for (const [note, event, fields] of NOTES) {
    events = [];
    const answer = await post({ note, view: "cli", visit, ...fields });
    assert.deepEqual([answer.status, answer.text, answer.headers["cache-control"]], [204, "", "no-store"], note);
    await eventually(() => events.length === 1);
    assert.deepEqual(events[0], {
      api_key: KEY,
      event,
      distinct_id: code(),
      timestamp: new Date(now).toISOString(),
      properties: { ...common(visit), view: "cli", ...fields },
    });
  }
});

test("the device, the browser and the system are short names, without versions", async () => {
  const AGENTS: [string, string, string, string][] = [
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1", "Mobile", "Safari", "iOS"],
    ["Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0 Mobile/15E148 Safari/604.1", "Tablet", "Chrome", "iOS"],
    ["Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36", "Mobile", "Samsung Internet", "Android"],
    ["Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36", "Tablet", "Chrome", "Android"],
    ["Mozilla/5.0 (Linux; Android 11; CUBOT KINGKONG) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36", "Mobile", "Chrome", "Android"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15", "Desktop", "Safari", "Mac OS X"],
    ["Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0", "Desktop", "Firefox", "Linux"],
    [`${CHROME} Edg/143.0.0.0`, "Desktop", "Microsoft Edge", "Windows"],
    [`${CHROME} OPR/125.0.0.0`, "Desktop", "Opera", "Windows"],
    [`Something ${SECRET}/1.0`, "Other", "Other", "Other"],
  ];
  for (const [agent, device, browser, system] of AGENTS) {
    events = [];
    await opened({}, { "User-Agent": agent });
    await eventually(() => events.length === 1);
    const { $device_type, $browser, $os } = events[0]!.properties;
    assert.deepEqual([$device_type, $browser, $os], [device, browser, system], agent);
  }
});

test("the country only comes from Vercel, and only as two capital letters", async () => {
  for (const country of ["xk", "XKX", SECRET, undefined]) await opened({}, { "X-Vercel-IP-Country": country });
  delete process.env.VERCEL;
  await opened();
  await eventually(() => events.length === 5);
  assert.ok(events.every((e) => !("$geoip_country_code" in e.properties)));
});

/* ---------- what is refused ---------- */

test("unknown names, fields and values are 400, never repeat what was sent, and send nothing", async () => {
  const visit = newVisit(now);
  const ok = { note: "check_started", view: "normal", visit, provider: "own", rules: 2, length: "short", text_from: "own", save_text: true };
  const finished = { note: "check_finished", view: "normal", visit, ...CHECKED };
  const bad: unknown[] = [
    "", "{", `"${SECRET}"`, "null", [], [ok], {},
    { ...ok, note: SECRET }, { ...ok, note: "constructor" }, { ...ok, note: "$pageview" }, { ...ok, note: ["check_started"] },
    { ...ok, text: SECRET }, { ...ok, referrer: "a.example" }, { ...ok, problem: "ours" },
    '{"note":"code_copied","view":"normal","visit":"' + visit + '","__proto__":{"a":1}}',
    { ...ok, view: SECRET }, { ...ok, view: undefined }, { ...ok, provider: SECRET }, { ...ok, provider: ["own"] },
    { ...ok, rules: 0 }, { ...ok, rules: 9 }, { ...ok, rules: 1.5 }, { ...ok, rules: "2" }, { ...ok, rules: undefined },
    { ...ok, save_text: "true" }, { ...ok, length: 5 }, { ...ok, text_from: null },
    { ...finished, problem: "ours" }, { ...finished, result: "error" }, { ...finished, result: "error", problem: SECRET },
    { ...finished, seconds: -1 }, { ...finished, seconds: 86_401 }, { ...finished, line_seconds: null },
    { note: "page_left", view: "cli", visit }, { note: "example_opened", view: "cli", visit, example: "ad" },
    { note: "check_left", view: "cli", visit, how: "button", during: SECRET, seconds: 1 },
    { note: "check_blocked", view: "cli", visit, reason: SECRET },
    { note: "page_opened", view: "normal", path: `/${SECRET}` }, { note: "page_opened", view: "normal", visit },
    { ...ok, padding: SECRET.repeat(300) },
  ];
  for (const [i, body] of bad.entries()) {
    // A visitor of its own each, so the limit has no part in this.
    const answer = await post(body, { "X-Forwarded-For": `203.0.113.${i}` });
    assert.deepEqual([answer.status, answer.text], [400, '{"error":"invalid_note"}'], JSON.stringify(body)?.slice(0, 120));
    assert.equal(answer.headers["cache-control"], "no-store");
  }
  assert.equal((await post(ok, { "Content-Type": "text/plain" })).status, 400);
  await quiet();
  assert.deepEqual([events, logs], [[], []]);
});

test("the visit id: a UUIDv7 of ours, not from the future and not too old", async () => {
  const { visit } = (await opened()).body;
  assert.match(visit, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(Number.parseInt(visit.replace("-", "").slice(0, 12), 16), now);
  assert.notEqual(newVisit(now), newVisit(now));
  const status = async (id: unknown) => (await post({ note: "code_copied", view: "normal", visit: id })).status;
  assert.deepEqual(await Promise.all([visit, newVisit(now + 59_000), newVisit(now - 23 * HOUR)].map(status)), [204, 204, 204]);
  const wrong = [newVisit(now + 61_000), newVisit(now - 23 * HOUR - 1), undefined, null, 7, "", SECRET, visit.toUpperCase(), `${visit}\n`,
    visit.replace(/^(.{14})7/, "$14"), visit.replace(/^(.{19})./, "$1c")];
  for (const id of wrong) assert.equal(await status(id), 400, String(id));
  // An id a little early never makes an event that is older than its session.
  await eventually(() => events.length === 4);
  assert.ok(events.some((e) => e.timestamp === new Date(now + 59_000).toISOString()));
});

/* ---------- when nothing is sent ---------- */

test("no POSTHOG_KEY, no GATE_SECRET or no address: the same answers, nothing sent, and one line in the log", async () => {
  const both = async (headers = {}) => {
    const first = await opened({}, headers);
    assert.equal(first.status, 200);
    assert.equal((await post({ note: "code_copied", view: "normal", visit: first.body.visit }, headers)).status, 204);
  };
  process.env.POSTHOG_KEY = " ";
  await both();
  delete process.env.POSTHOG_KEY;
  await both();
  assert.deepEqual(logs, ["Visits aren't counted: POSTHOG_KEY is not set."]);
  process.env.POSTHOG_KEY = KEY;
  await both({ "X-Forwarded-For": SECRET });
  delete process.env.GATE_SECRET;
  await both();
  assert.equal(logs.length, 2);
  await quiet();
  assert.equal(events.length, 0);
});

test("bots get normal answers, and nothing is sent", async () => {
  const bots = ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "SomeCrawler/1.0", "a Spider", CHROME.replace("Chrome", "HeadlessChrome"),
    "facebookexternalhit/1.1", "WhatsApp/2.23", "Slackbot-LinkExpanding 1.0", "Google-PageRenderer Google (+https://developers.google.com/+/web/snippet/) preview", undefined];
  for (const agent of bots) {
    const { status, body } = await opened({}, { "User-Agent": agent });
    assert.deepEqual([status, typeof body.visit], [200, "string"], String(agent));
    assert.equal((await post({ note: "code_copied", view: "normal", visit: body.visit }, { "User-Agent": agent })).status, 204);
  }
  await quiet();
  assert.equal(events.length, 0);
});

test("60 notes a minute per visitor; then 204 and nothing is sent, until the next minute", async () => {
  const visit = newVisit(now);
  const copied = (ip = IP) => post({ note: "code_copied", view: "normal", visit }, { "X-Forwarded-For": ip });
  const answers = await Promise.all(Array.from({ length: 70 }, () => copied()));
  assert.ok(answers.every((a) => a.status === 204));
  const late = await opened();
  assert.deepEqual([late.status, late.text], [204, ""]);
  await quiet();
  assert.equal(events.length, 60);
  await copied("198.51.100.8");
  await eventually(() => events.length === 61);
  at(now + 60_000);
  await copied();
  await eventually(() => events.length === 62);
});

test("PostHog slow, down or refusing: the visitor's answer is still fast and correct, and only the status is logged", async () => {
  noteTiming.timeoutMs = 1_000;
  posthog = "hang";
  const started = performance.now();
  const first = await opened();
  assert.deepEqual([first.status, (await post({ note: "code_copied", view: "normal", visit: first.body.visit })).status], [200, 204]);
  assert.ok(performance.now() - started < 800);
  await eventually(() => events.length === 2);
  await new Promise((r) => setTimeout(r, 1_000));
  await eventually(() => logs.length === 2);
  posthog = "refuse";
  assert.equal((await opened()).status, 200);
  await eventually(() => logs.length === 3);
  posthog = "network";
  assert.equal((await opened()).status, 200);
  await eventually(() => logs.length === 4);
  assert.deepEqual(logs, ["PostHog didn't take a note: timeout.", "PostHog didn't take a note: timeout.", "PostHog refused a note (500).", "PostHog didn't take a note: network error."]);
});

/* ---------- one visitor a day ---------- */

test("distinct_id: one per visitor and day, and never a code of the limits", async () => {
  assert.equal(code(), code());
  const others = [code("2026-12-25"), code(undefined, "198.51.100.8"), code(undefined, undefined, `${CHROME}x`)];
  assert.equal(new Set([code(), ...others]).size, 4);
  const req = { headers: { "x-forwarded-for": IP }, socket: {} } as never;
  for (const limit of [visitorOf(req), feedbackVisitorOf(req), personOf(IP)]) assert.ok(![code(), ...others].includes(limit));
  // One home usually has a whole /64.
  await opened({}, { "X-Forwarded-For": "2001:db8:1:2::1" });
  await opened({}, { "X-Forwarded-For": "2001:db8:1:2:ffff::9" });
  await opened({}, { "X-Forwarded-For": "2001:db8:1:3::1" });
  await eventually(() => events.length === 3);
  const ids = events.map((e) => e.distinct_id);
  assert.deepEqual([ids[0] === ids[1], ids[0] === ids[2]], [true, false]);
});

test("a visit over midnight keeps its id; a new visit after it gets another one", async () => {
  at(Date.parse("2026-12-24T23:59:30Z"));
  const { visit } = (await opened()).body;
  at(Date.parse("2026-12-25T00:10:00Z"));
  await post({ note: "page_left", view: "normal", visit, seconds: 630 });
  await opened();
  await eventually(() => events.length === 3);
  assert.deepEqual(events.map((e) => e.distinct_id), [code(), code(), code("2026-12-25")]);
});

/* ---------- what never goes out ---------- */

test("a secret word in any place never reaches PostHog or the log, and neither does the address", async () => {
  const visit = newVisit(now), agent = `${CHROME} ${SECRET}`;
  const said = { text: SECRET, rules: [SECRET], reasons: SECRET, email: `${SECRET}@example.org`, input: `check "${SECRET}"` };
  await opened({ referrer: `a.example/${SECRET}`, utm_source: `${SECRET} x`, utm_medium: `${SECRET}@x.y`, utm_campaign: `/${SECRET}` }, { "User-Agent": agent, Referer: `https://a.example/${SECRET}`, Cookie: SECRET });
  for (const [note, , fields] of NOTES) {
    await post({ note, view: "normal", visit, ...fields }, { "User-Agent": agent });
    await post({ note, view: "normal", visit, ...fields, ...said }, { "User-Agent": agent });
  }
  await eventually(() => events.length === NOTES.length + 1);
  // This test, and everything the others sent and logged.
  for (const all of [allEvents.join("\n"), allLogs.join("\n")]) for (const never of [SECRET, IP, "2001:db8", "198.51.100", "AppleWebKit"]) assert.ok(!all.includes(never), never);
  assert.ok(!allLogs.join("\n").includes(KEY));
});
