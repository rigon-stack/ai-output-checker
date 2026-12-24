// POST /web/notes: the page's short notes about a visit, checked here and passed on to PostHog. People paste private
// text on the page, so PostHog's own script isn't used, and nothing a browser sends is ever copied: a note has a fixed
// name and fixed fields, and every event is built here from the checked values.
import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import type { Request } from "express";
import { logOnce } from "./log.js";
import { knownAddress, visitorOf } from "./speed.js";

const POSTHOG_URL = "https://eu.i.posthog.com/i/v0/e/";
const HOST = "ai-output-checker.vercel.app";
// Not the label in speed.ts, so the daily code can never equal a code of the limits.
const KEY_LABEL = "ai-output-checker visit count v1";
export const MAX_NOTE_SIZE = "2kb";
const NOTES_PER_MINUTE = 60;
// So that many addresses at once can't fill the memory within one minute.
const MAX_VISITORS = 10_000;
const MINUTE_MS = 60_000;
const MAX_VISIT_MS = 23 * 60 * MINUTE_MS;

// Tests make this short.
export const noteTiming = { timeoutMs: 5_000 };

/* ---------- the notes ---------- */

type Value = string | number | boolean;
type Check = (value: unknown) => boolean;
const oneOf = (...values: string[]): Check => (value) => typeof value === "string" && values.includes(value);
const whole = (min: number, max: number): Check => (value) => Number.isInteger(value) && Number(value) >= min && Number(value) <= max;
const flag: Check = (value) => typeof value === "boolean";

const seconds = whole(0, 86_400);
const provider = oneOf("own", "openrouter");
const textFrom = oneOf("own", "example");
const view = oneOf("normal", "cli");

// Every field is required, and no other is allowed.
const FIELDS: Record<string, Record<string, Check>> = {
  page_opened: {},
  page_left: { seconds },
  example_opened: { example: oneOf("healthcare", "support", "product") },
  check_started: { provider, rules: whole(1, 8), length: oneOf("short", "medium", "long"), text_from: textFrom, save_text: flag },
  check_finished: { result: oneOf("pass", "flag"), provider, text_from: textFrom, seconds, line_seconds: seconds },
  check_blocked: { reason: oneOf("too_many_checks", "already_running", "busy", "server_down", "backup_used_up") },
  check_left: { how: oneOf("button", "closed", "lost_place"), during: oneOf("line", "checking"), seconds },
  code_copied: {},
};
// A check that ended with a problem also says which one.
const FAILED = {
  ...FIELDS.check_finished,
  result: oneOf("error"),
  problem: oneOf("stopped", "too_long", "openrouter_failed", "offline", "ours"),
};
// The names PostHog's own reports are built on.
const POSTHOG_NAME: Record<string, string> = { page_opened: "$pageview", page_left: "$pageleave" };

// Only on page_opened, and never a reason to refuse it: a bad value is left out. The last part of a host starts with a
// letter, so an IP address is not a host here.
const LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const HOST_NAME = new RegExp(`^(?:${LABEL}\\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$`, "i");
const UTM = /^[A-Za-z0-9._-]{1,40}$/;
const isHost: Check = (value) => typeof value === "string" && value.length <= 100 && HOST_NAME.test(value);
const isUtm: Check = (value) => typeof value === "string" && UTM.test(value);
const ARRIVAL: Record<string, Check> = { referrer: isHost, utm_source: isUtm, utm_medium: isUtm, utm_campaign: isUtm };

type Note = { name: string; visit: string | null; view: string; values: Record<string, Value>; arrival: Record<string, string> };

// null for anything that isn't exactly one of the notes.
export function readNote(body: unknown, now: number): Note | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { note: name, view: from, visit, ...rest } = body as Record<string, unknown>;
  if (typeof name !== "string" || !Object.hasOwn(FIELDS, name) || !view(from)) return null;
  const opened = name === "page_opened";
  if (opened ? visit !== undefined : !validVisit(visit, now)) return null;
  const fields = name === "check_finished" && rest.result === "error" ? FAILED : FIELDS[name]!;
  if (Object.keys(rest).some((key) => !Object.hasOwn(fields, key) && !(opened && Object.hasOwn(ARRIVAL, key)))) return null;

  const values: Record<string, Value> = {};
  for (const [key, valid] of Object.entries(fields)) {
    if (!valid(rest[key])) return null;
    values[key] = rest[key] as Value;
  }
  const arrival: Record<string, string> = {};
  for (const [key, valid] of Object.entries(ARRIVAL)) {
    if (opened && valid(rest[key])) arrival[key] = rest[key] as string;
  }
  return { name, visit: opened ? null : (visit as string), view: from as string, values, arrival };
}

/* ---------- the visit id ---------- */

// A UUIDv7: 48 bits of time, then random ones. Made here and not in the page, because a visitor's clock can be wrong
// and PostHog ignores a session whose id is newer than its events.
export function newVisit(now: number): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(now, 0, 6);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}
const visitTime = (visit: string) => Number.parseInt(visit.slice(0, 8) + visit.slice(9, 13), 16);

// The copies of the app on Vercel don't have exactly the same clock, so an id may be up to a minute early.
function validVisit(visit: unknown, now: number): boolean {
  if (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit)) return false;
  const age = now - visitTime(visit);
  return age >= -MINUTE_MS && age <= MAX_VISIT_MS;
}

/* ---------- the visitor ---------- */

// "preview" and the names after it fetch a page to show a link to it. Cubot makes phones.
const BOT = /(?<!cu)bot|crawl|spider|headless|preview|facebookexternalhit|whatsapp|embedly|inspectiontool|lighthouse/i;

// Short names only, never a version. The order matters: Edge, Opera and Samsung's browser also say Chrome, and Chrome
// also says Safari.
const BROWSERS: [RegExp, string][] = [
  [/Edg(e|A|iOS)?\//, "Microsoft Edge"],
  [/OPR\/|Opera/, "Opera"],
  [/SamsungBrowser/, "Samsung Internet"],
  [/Firefox|FxiOS/, "Firefox"],
  [/Chrome|CriOS|Chromium/, "Chrome"],
  [/Safari/, "Safari"],
];
const SYSTEMS: [RegExp, string][] = [
  [/Windows/, "Windows"],
  [/iPhone|iPad|iPod/, "iOS"],
  [/Android/, "Android"],
  [/CrOS/, "Chrome OS"],
  [/Macintosh|Mac OS X/, "Mac OS X"],
  [/Linux/, "Linux"],
];
const DEVICES: [RegExp, string][] = [
  [/iPad|Tablet|Android(?!.*Mobile)/, "Tablet"],
  [/Mobi|iPhone|iPod/, "Mobile"],
  [/Windows|Macintosh|Linux|CrOS/, "Desktop"],
];
const nameIn = (list: [RegExp, string][], agent: string) => list.find(([pattern]) => pattern.test(agent))?.[1] ?? "Other";

// The same visitor gets the same code for one day (UTC). The day is the one the visit began on, so a visit over
// midnight stays one visitor. null: without the secret or an address nobody can be told apart, so nothing is counted.
export function dailyCode(address: string | null, agent: string, day: string): string | null {
  const secret = process.env.GATE_SECRET?.trim();
  if (!secret || !address) return null;
  const key = Buffer.from(hkdfSync("sha256", secret, "", KEY_LABEL, 32));
  return createHmac("sha256", key).update(`${day}\n${address}\n${agent}`).digest("hex");
}

// In memory, for each copy of the app: the notes must not add work for the database. Everything is forgotten when a
// new minute starts.
const counts = new Map<string, number>();
let countedMinute = 0;
function overLimit(visitor: string, now: number): boolean {
  const minute = Math.floor(now / MINUTE_MS);
  if (minute !== countedMinute) {
    counts.clear();
    countedMinute = minute;
  }
  const count = counts.get(visitor) ?? 0;
  if (count >= NOTES_PER_MINUTE || (count === 0 && counts.size >= MAX_VISITORS)) return true;
  counts.set(visitor, count + 1);
  return false;
}

/* ---------- PostHog ---------- */

type Event = { event: string; distinct_id: string; timestamp: string; properties: Record<string, Value> };

function eventOf(note: Note, visit: string, visitor: string, req: Request, now: number): Event {
  const agent = req.headers["user-agent"] ?? "";
  const { referrer, ...utm } = note.arrival;
  const query = new URLSearchParams(utm).toString();
  const from = referrer?.toLowerCase();
  const country = process.env.VERCEL ? req.headers["x-vercel-ip-country"] : undefined;
  return {
    event: POSTHOG_NAME[note.name] ?? note.name,
    distinct_id: visitor,
    // Never before the visit id, which another copy of the app may have made with a slightly faster clock.
    timestamp: new Date(Math.max(now, visitTime(visit))).toISOString(),
    properties: {
      // No profile of a person, and no place looked up from the address: that would be the one of our own server.
      $process_person_profile: false,
      $geoip_disable: true,
      // Other projects share this PostHog project.
      app: "ai-output-checker",
      $session_id: visit,
      $current_url: `https://${HOST}/${query && `?${query}`}`,
      $host: HOST,
      $pathname: "/",
      $device_type: nameIn(DEVICES, agent),
      $browser: nameIn(BROWSERS, agent),
      $os: nameIn(SYSTEMS, agent),
      ...(typeof country === "string" && /^[A-Z]{2}$/.test(country) ? { $geoip_country_code: country } : {}),
      view: note.view,
      ...(note.name === "page_opened" ? arrivalOf(from && from !== HOST ? from : "$direct") : {}),
      ...utm,
      ...note.values,
    },
  };
}
const arrivalOf = (from: string) => ({ $referrer: from, $referring_domain: from });

// Never throws. Only the status is logged: PostHog's own message can repeat what it was sent.
async function sendEvent(key: string, event: Event): Promise<void> {
  try {
    const response = await fetch(POSTHOG_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: key, ...event }),
      redirect: "error",
      signal: AbortSignal.timeout(noteTiming.timeoutMs),
    });
    await response.body?.cancel();
    if (!response.ok) console.error(`PostHog refused a note (${response.status}).`);
  } catch (err) {
    const timedOut = (err as Error | undefined)?.name === "TimeoutError";
    console.error(`PostHog didn't take a note: ${timedOut ? "timeout" : "network error"}.`);
  }
}

/* ---------- the route ---------- */

// body null means 204. deliver sends the event and never throws; without it there is nothing to send.
export type NoteAnswer = { status: number; body: Record<string, unknown> | null; deliver?: () => Promise<void> };

export const invalidNote = (): NoteAnswer => ({ status: 400, body: { error: "invalid_note" } });

export function takeNote(req: Request): NoteAnswer {
  const now = Date.now();
  const note = readNote(req.body, now);
  if (!note) return invalidNote();
  if (overLimit(visitorOf(req), now)) return { status: 204, body: null };

  // The page gets its id even when nothing is counted, so it behaves the same everywhere.
  const visit = note.visit ?? newVisit(now);
  const answer: NoteAnswer = note.visit ? { status: 204, body: null } : { status: 200, body: { visit } };
  const agent = req.headers["user-agent"] ?? "";
  if (!agent || BOT.test(agent)) return answer;
  const key = process.env.POSTHOG_KEY?.trim();
  if (!key) {
    logOnce("Visits aren't counted: POSTHOG_KEY is not set.");
    return answer;
  }
  const visitor = dailyCode(knownAddress(req), agent, new Date(visitTime(visit)).toISOString().slice(0, 10));
  if (!visitor) {
    logOnce("A visit wasn't counted: GATE_SECRET is not set, or the visitor has no usable address.");
    return answer;
  }
  // Built now, not when it is sent, so the times keep the order in which the notes arrived.
  const event = eventOf(note, visit, visitor, req, now);
  return { ...answer, deliver: () => sendEvent(key, event) };
}
