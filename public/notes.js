// Counting visits: which notes the page sends to our own server (POST /web/notes), and when. A note never has the text,
// the rules or anything else a visitor typed: only fixed words and numbers. No DOM in here, so tests/notes-page.test.ts
// can run all of it. Nothing in here may ever change or break the page, so every failure is silent.
import { charCount } from './flow.js';

const AWAY_MS = 30 * 60000;
const MAX_WAITING = 20;
const MAX_LEFT = 10;
const DAY_S = 86400;

/* ---------- not being counted ---------- */

// /?count=off switches counting off for this browser and /?count=on switches it back on. Then only that parameter
// leaves the address; the others stay letter for letter. storage is a function, because just touching localStorage
// can fail; then the choice holds until the page is closed.
export function createSwitch({ location, history, storage }) {
  let offHere = false;
  const set = (off) => {
    offHere = off;
    try { if (off) storage().setItem('aoc-count', 'off'); else storage().removeItem('aoc-count'); } catch (e) { /* only offHere */ }
  };
  const said = new URLSearchParams(location.search).get('count');
  if (said === 'off' || said === 'on') {
    set(said === 'off');
    const rest = location.search.slice(1).split('&').filter((part) => !/^count(=|$)/.test(part)).join('&');
    try { history.replaceState(history.state, '', location.pathname + (rest && '?' + rest) + location.hash); } catch (e) { /* it stays */ }
  }
  return {
    // Read every time, so another open tab stops too.
    off() {
      try { return offHere || storage().getItem('aoc-count') === 'off'; } catch (e) { return offHere; }
    },
    on: () => set(false),
  };
}

/* ---------- where a visitor came from ---------- */

// Only the host of the page before, never its path, and the utm values that look like one. A longer or stranger value
// doesn't even leave the page.
export function arrivedFrom(referrer, location) {
  const out = {};
  try {
    const { hostname } = new URL(referrer);
    if (hostname && hostname !== location.hostname && hostname.length <= 100) out.referrer = hostname;
  } catch (e) { /* no referrer */ }
  const said = new URLSearchParams(location.search);
  ['utm_source', 'utm_medium', 'utm_campaign'].forEach((key) => {
    const value = said.get(key);
    if (value && /^[A-Za-z0-9._-]{1,40}$/.test(value)) out[key] = value;
  });
  return out;
}

/* ---------- one check ---------- */

const REASON = { fast: 'too_many_checks', open: 'already_running', long: 'busy' };
const PROBLEM = { stopped: 'stopped', toolong: 'too_long', orfail: 'openrouter_failed', offline: 'offline' };
const wholeSeconds = (ms) => Math.min(DAY_S, Math.max(0, Math.round(ms / 1000)));

// Turns what the flow says about a check (see createFlow) into at most one ending. Asking only for the reasons again
// isn't a new check, so it has no start and no ending here.
export function createCheckNotes(now) {
  let run = null;
  function end(note, fields) {
    run = null;
    return { note, ...fields };
  }
  // The time in the line up to now.
  const inLine = () => run.lineMs + (run.during === 'line' ? now() - run.lineSince : 0);
  function finished(result, problem) {
    const { provider, from, since } = run;
    return end('check_finished', { result, provider, text_from: from, seconds: wholeSeconds(now() - since), line_seconds: wholeSeconds(inLine()), ...(problem ? { problem } : {}) });
  }
  const left = (how) => end('check_left', { how, during: run.during, seconds: wholeSeconds(now() - run.since) });
  const answered = (body) => finished(body.result === 'flag' ? 'flag' : 'pass');
  function noticed({ notice, data }) {
    if (notice === 'left') return left('button');
    if (notice === 'lost') return left('lost_place');
    // A try with OpenRouter only ends in "many people are checking" when the backup is used up.
    if (notice === 'long' && data.via) return end('check_blocked', { reason: 'backup_used_up' });
    if (Object.hasOwn(REASON, notice)) return end('check_blocked', { reason: REASON[notice] });
    return finished('error', PROBLEM[notice] ?? 'ours');
  }
  return {
    running: () => run !== null,
    started({ openRouter, text, rules, noSave, example }) {
      const provider = openRouter ? 'openrouter' : 'own', from = example ? 'example' : 'own', n = charCount(text);
      run = { provider, from, since: now(), during: 'checking', lineMs: 0, lineSince: 0 };
      return { note: 'check_started', provider, rules, length: n <= 280 ? 'short' : n <= 1000 ? 'medium' : 'long', text_from: from, save_text: !noSave };
    },
    // left: how many OpenRouter checks are left today. Returns the ending, or null.
    on(state, left) {
      if (!run) return null;
      switch (state.kind) {
        case 'line':
          if (run.during !== 'line') { run.during = 'line'; run.lineSince = now(); }
          return null;
        case 'checking':
          run.lineMs = inLine();
          run.during = 'checking';
          // Our server can take over a check that was meant for OpenRouter.
          run.provider = state.provider;
          return null;
        case 'reasons':
        case 'missing':
          return answered(state.ref.body);
        case 'done':
          return answered(state.body);
        case 'notice':
          return noticed(state);
        case 'notSent':
          return end('check_blocked', { reason: run.provider === 'openrouter' || left === 0 ? 'backup_used_up' : 'server_down' });
        default: // invalid: the page let something through that our server doesn't take
          return finished('error', 'ours');
      }
    },
    // The page is going away.
    closed: () => (run ? left('closed') : null),
  };
}

/* ---------- one visit ---------- */

// view(): 'normal' or 'cli'. off(): this browser isn't counted.
export function createNotes({ fetch, now, view, off }) {
  const check = createCheckNotes(now);
  // Our server makes the id of a visit. It is only kept here, never stored. waiting: notes made before it arrived;
  // null when there is no visit to count.
  let id = null, waiting = null, visits = 0;
  let shownSince = null, shownMs = 0, leaves = 0, hiddenAt = null, renew = false;

  const post = (body) => fetch('/web/notes', { method: 'POST', keepalive: true, cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const deliver = (body) => { Promise.resolve(post({ ...body, visit: id })).catch(() => {}); };
  function send(note) {
    if (!note || off()) return;
    const body = { ...note, view: view() };
    if (id) deliver(body);
    else if (waiting && waiting.length < MAX_WAITING) waiting.push(body);
  }
  async function open(hidden, from = {}) {
    const visit = ++visits;
    id = null;
    waiting = null;
    renew = false;
    shownMs = leaves = 0;
    shownSince = hidden ? null : now();
    hiddenAt = hidden ? now() : null;
    if (off()) return;
    waiting = [];
    let made = null;
    try {
      const res = await post({ note: 'page_opened', view: view(), ...from });
      if (res.status === 200) made = (await res.json()).visit;
    } catch (e) { /* not counted */ }
    // A newer visit has begun since.
    if (visit !== visits) return;
    const early = waiting;
    waiting = null;
    if (typeof made !== 'string' || off()) return;
    id = made;
    early.forEach(deliver);
  }
  // After a long time away it is a new visit, but a check keeps the visit it began in.
  function renewIfDone() { if (renew && !check.running()) open(false); }

  const all = {
    opened: open,
    example: (name) => send({ note: 'example_opened', example: name }),
    copied: () => send({ note: 'code_copied' }),
    // Switched on again in the middle of a check: no ending without a start.
    started(input) { if (!off()) send(check.started(input)); },
    check(state, left) {
      const ending = check.on(state, left);
      if (!ending) return;
      send(ending);
      if (hiddenAt === null) renewIfDone();
    },
    // The next shown() starts the new visit, if one is due: this page may never come back.
    closed: () => send(check.closed()),
    hidden() {
      if (hiddenAt !== null) return;
      hiddenAt = now();
      if (shownSince !== null) shownMs += now() - shownSince;
      shownSince = null;
      if (leaves++ < MAX_LEFT) send({ note: 'page_left', seconds: wholeSeconds(shownMs) });
    },
    // Can come twice for one return (visibilitychange and pageshow).
    shown() {
      if (hiddenAt !== null) {
        if (now() - hiddenAt > AWAY_MS) renew = true;
        hiddenAt = null;
        shownSince = now();
      }
      renewIfDone();
    },
  };
  return Object.fromEntries(Object.entries(all).map(([name, run]) => [name, (...args) => {
    try { Promise.resolve(run(...args)).catch(() => {}); } catch (e) { /* never the page's problem */ }
  }]));
}
