// What the page says and does for every answer of the web routes. No DOM in here, so tests/flow.test.ts can run all of
// it: the clock, the timers and fetch are passed in. app.js draws the states, for the Normal and the CLI view.

// The same limits as the API; tests/page.test.ts compares them with src/limits.ts.
export const MAX_TEXT = 2000;
export const MAX_RULES = 8;
export const MAX_RULE = 500;
export const CHECKS_PER_MINUTE = 5;
export const MAX_MESSAGE = 2000;
export const MAX_EMAIL = 254;

const POLL_MS = 1000;
const STATUS_AGAIN_MS = 30000;
const SLOW_AFTER_MS = 8000;
// The gate drops a check nobody asked about for this long.
const DROPPED_AFTER_MS = 30000;
const UNREACHABLE_MS = 20000;
const NETWORK_ERRORS = 3;
const READ_TIMEOUT_MS = 10000;
const OWN_TIMEOUT_MS = 30000;
const OPENROUTER_TIMEOUT_MS = 60000;

// Characters counted as Unicode code points, the same way as the API.
export function charCount(s) { let n = 0; for (const _ of s) n++; return n; }

/* ---------- texts ---------- */

const comma = (n) => n.toLocaleString('en-US');
const isNumber = (x) => typeof x === 'number' && Number.isFinite(x);

export function textCount(text) {
  const over = charCount(text.trim()) - MAX_TEXT;
  if (over > 0) return { over: true, text: comma(over) + (over === 1 ? ' character' : ' characters') + ' too long' };
  const left = Math.abs(over);
  return { over: false, text: comma(left) + (left === 1 ? ' character left' : ' characters left') };
}
export const ruleCount = (n) => (n === MAX_RULES - 1 ? '1 rule left' : Math.max(0, MAX_RULES - n) + ' rules left');
export const TEXT = {
  needText: 'Add a text to check.',
  needRule: 'Add at least one rule.',
  longRule: `Keep each rule to ${MAX_RULE} characters or fewer.`,
  slow: 'Still checking. Longer texts and more rules take more time.',
  finding: 'Finding the exact words and the reason',
  missed: "We couldn't get the exact words and the reason. The answer above still counts.",
  missedOpen: "Another check from your connection is still running. Try again when it's done.",
  viaOpenRouter: 'OpenRouter is checking this.',
};

// 24-hour, in the visitor's own time.
const clock = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
// Now plus the wait, rounded up to a full minute.
export const clockAfter = (now, waitSeconds) => clock(Math.ceil((now + waitSeconds * 1000) / 60000) * 60000);
function resetTime(resetsAt) {
  const at = resetsAt ? Date.parse(resetsAt) : NaN;
  return clock(Number.isNaN(at) ? new Date().setUTCHours(24, 0, 0, 0) : at);
}

// info is what we know about the server: { server: 'up' | 'busy' | 'down' | null, left, limit, resetsAt }.
// Checks left are only about OpenRouter. When the API couldn't count them, no number is shown.
const counted = (info) => (isNumber(info.left) && isNumber(info.limit) ? ` ${info.left} of ${info.limit} checks left today, shared by all visitors.` : '');
const allOf = (info) => (isNumber(info.limit) ? info.limit + ' ' : '');
export const noneLeft = (info) => info.left === 0;

// What OpenRouter does with a text. Always shown before anything is sent there.
export const fair = (noSave) => (noSave
  ? 'It doesn\'t train on your text, but it may store it, even though "Don\'t save my text" is ticked.'
  : "It doesn't train on your text, but it may store it.");

// The box before a check, while our server is down.
export function banner(info, noSave) {
  if (info.server !== 'down') return null;
  if (noneLeft(info)) {
    return { head: `Our server is down, and today's ${allOf(info)}OpenRouter checks are used up.`,
      body: `You can check again at ${resetTime(info.resetsAt)}, or earlier if our server comes back. The saved examples still work.` };
  }
  return { head: 'Our server is down, so OpenRouter will check your text.', body: fair(noSave) + counted(info) };
}

// What the Check button does when nothing is running: check on our server ('own'), with OpenRouter ('or'), or nothing.
export const checkAction = (info) => (info.server !== 'down' ? 'own' : noneLeft(info) ? null : 'or');

// The quiet lines under a result.
export function lines(info, { provider, noSave }) {
  const out = [];
  if (provider === 'openrouter') out.push('Checked by OpenRouter' + (info.server === 'down' ? ', because our server is down.' : '.') + counted(info));
  if (noSave) out.push('Your text was not saved.');
  return out;
}

const OPENROUTER = 'Check with OpenRouter';

// Every case without an answer (yet). data: { via: the last try was with OpenRouter, at, place, waitSeconds }.
// act: 'own' and 'or' start the check, 'leave' leaves the line. Only a button named OpenRouter has 'or'.
export function notice(kind, data, info, noSave) {
  const or = { label: OPENROUTER, act: 'or' };
  const note = 'About OpenRouter: ' + fair(noSave).replace(/^It/, 'it') + counted(info);
  const spent = `OpenRouter's ${allOf(info)}checks for today are used up too, so it can't step in.`;
  const used = noneLeft(info);
  // After a try with OpenRouter, trying again means OpenRouter again for as long as our server is down; then the
  // button says so.
  const viaAgain = !!data.via && checkAction(info) === 'or';
  const again = (label = 'Try again') => (viaAgain ? { acts: [or], note } : { acts: [{ label, act: 'own' }] });
  switch (kind) {
    case 'line': {
      const s = Math.max(1, data.waitSeconds);
      return { head: `You're number ${data.place} in line`, body: `About ${s} ${s === 1 ? 'second' : 'seconds'}. Your check starts by itself, so keep this page open.`, acts: [{ label: 'Leave the line', act: 'leave' }] };
    }
    case 'long': {
      const body = (data.at ? `Try again around ${data.at}.` : 'Try again in a few minutes.') + ' Your text and rules stay here.', own = { label: 'Try again', act: 'own' };
      return used ? { head: 'Many people are checking right now', body: body + ' ' + spent, acts: [own] }
        : { head: 'Many people are checking right now', body, acts: [own, or], note };
    }
    case 'stopped': {
      const own = { label: 'Try again', act: 'own' }, head = 'Our server stopped during your check', start = "There's no answer yet. Your text and rules are still here. ";
      return used ? { red: true, head, body: start + spent + ' Try again in a few minutes.', acts: [own] }
        : { red: true, head, body: start + 'OpenRouter can check them now, or try again in a few minutes.', acts: [or, own], note };
    }
    case 'toolong':
      return { red: true, head: 'This check took too long, so we stopped it', body: 'Try again, or use a shorter text or fewer rules.', ...again() };
    case 'orfail':
      return { red: true, head: "OpenRouter couldn't check this",
        body: (data.down ? "Our server is down too, so there's no answer right now." : "It didn't give an answer.") + ' Your text and rules are still here. Try again in a few minutes.', ...again() };
    case 'offline':
      return { red: true, head: "You're offline", body: 'Your text and rules are still here. Check your internet connection, then try again.', ...again() };
    case 'fast':
      return { head: 'That was a lot of checks in one minute', body: `Wait a moment, then try again. Each visitor can run ${CHECKS_PER_MINUTE} checks a minute, so there's room for everyone.`, ...again() };
    case 'open':
      return { head: 'Another check from your connection is still running', body: "Wait until it's done, then try again. Your text and rules stay here.", ...again() };
    case 'lost':
      return { head: 'You lost your place in line', body: 'The page was in the background for too long. Your text and rules are still here.', ...again('Check again') };
    case 'left':
      return { head: 'You left the line', body: 'Your text and rules are still here.', ...again('Check') };
    default:
      return { red: true, head: 'Something on our side is broken', body: "We can't check texts right now. Your text and rules are still here. Try again in a few minutes.", ...again() };
  }
}

/* ---------- the result ---------- */

// Turns the API's answer into { text, rules, verdict, segs: [[words, mark]], notes: [{ why, rule, mark }] }.
// Each rule is underlined in one place: the first place its words appear. Words of two rules that overlap are
// underlined once, as one piece, with both notes. mark 0: nothing in the text is underlined for it.
export function resultOf(text, rules, body) {
  const broken = Array.isArray(body.broken) ? body.broken : [];
  if (body.result !== 'flag') {
    return { text, rules, verdict: 'Pass', segs: [[text, 0]], notes: [{ why: 'No rules broken.', rule: '', mark: 0 }] };
  }
  const places = [], loose = [], done = new Set();
  broken.forEach((b) => {
    if (!b || done.has(b.rule)) return;
    done.add(b.rule);
    const note = { why: String(b.reason ?? ''), rule: typeof rules[b.rule] === 'string' ? rules[b.rule] : '' };
    const at = typeof b.words === 'string' && b.words ? text.indexOf(b.words) : -1;
    if (at < 0) loose.push(note);
    else places.push({ from: at, to: at + b.words.length, notes: [note] });
  });
  places.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged = [];
  places.forEach((p) => {
    const last = merged[merged.length - 1];
    if (last && p.from < last.to) { last.to = Math.max(last.to, p.to); last.notes.push(...p.notes); } else merged.push(p);
  });
  const segs = [], notes = [];
  let pos = 0;
  merged.forEach((m, i) => {
    if (m.from > pos) segs.push([text.slice(pos, m.from), 0]);
    segs.push([text.slice(m.from, m.to), i + 1]);
    m.notes.forEach((n) => notes.push({ ...n, mark: i + 1 }));
    pos = m.to;
  });
  if (pos < text.length) segs.push([text.slice(pos), 0]);
  loose.forEach((n) => notes.push({ ...n, mark: 0 }));
  return { text, rules, verdict: 'Flag', segs, notes };
}

/* ---------- buttons that name OpenRouter ---------- */

// A button must never change its meaning under the pointer. When what a button in one place does changes between our
// server and OpenRouter, or a button for OpenRouter appears, clicks on that place are ignored for a second.
export const SETTLE_MS = 1000;
export function createGuard(now) {
  const places = new Map();
  return {
    // Tell it what the button in this place does now: 'own', 'or', another action, or null when there is none.
    show(place, act) {
      const was = places.get(place);
      if (!act) places.delete(place);
      else if (!was) places.set(place, { act, since: act === 'or' ? now() : -Infinity });
      // After "Leave the line" the Check button takes its place, so a double click must not start a check again.
      else if (was.act !== act) places.set(place, { act, since: [act, was.act].some((a) => a === 'or' || a === 'leave') ? now() : -Infinity });
    },
    // May a click on this place do this now?
    ready(place, act) {
      const is = places.get(place);
      return !!is && is.act === act && now() - is.since >= SETTLE_MS;
    },
  };
}

/* ---------- the form ---------- */

// Moves the rule typed in the field into the list. Nothing changes when the field is empty or the list is full; a rule
// that is too long stays in the field.
export function addTyped({ rules, draft }) {
  const typed = draft.trim();
  if (!typed || rules.length >= MAX_RULES) return { rules, draft, tooLong: false };
  if (charCount(typed) > MAX_RULE) return { rules, draft, tooLong: true };
  return { rules: rules.concat(typed), draft: '', tooLong: false };
}
// What a click on Check reads from the form. A rule that is typed but not added yet counts too.
// field: where the first problem is, 'text' or 'rule'; null means the check can start.
export function readForm({ text, rules, draft }) {
  const added = addTyped({ rules, draft }), read = text.trim();
  const textMsg = read ? null : TEXT.needText;
  const ruleMsg = added.tooLong ? TEXT.longRule : added.rules.length ? null : TEXT.needRule;
  const field = textMsg ? 'text' : ruleMsg ? 'rule' : textCount(read).over ? 'text' : null;
  return { text: read, rules: added.rules, draft: added.draft, textMsg, ruleMsg, field };
}

/* ---------- requests ---------- */

const isObject = (x) => typeof x === 'object' && x !== null && !Array.isArray(x);

// One request that never throws: { status, body }, or { failed: 'network' | 'timeout' }. body is {} when it isn't JSON.
export async function request(env, path, { method = 'GET', body, timeoutMs = READ_TIMEOUT_MS, keepalive = false, controller = new AbortController() } = {}) {
  let late = false;
  const timer = env.setTimeout(() => { late = true; controller.abort(); }, timeoutMs);
  try {
    const res = await env.fetch(path, { method, cache: 'no-store', keepalive, signal: controller.signal,
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* not from our app */ }
    return { status: res.status, body: isObject(json) ? json : {} };
  } catch (e) {
    return { failed: late ? 'timeout' : 'network' };
  } finally {
    env.clearTimeout(timer);
  }
}

/* ---------- the flow ---------- */

// Follows one check at a time and what we know about the server.
// onServer(info): the server or the checks left changed.
// onCheck(state): where the check is now. kind is one of
//   checking { provider, slow } | line { place, waitSeconds } | reasons { ref } | missing { ref, open } |
//   done { provider, body, text, rules, noSave } | notice { notice, data } | invalid { message, field } |
//   notSent {}: our server is down and the text wasn't sent; what was there before stays.
// ref is a check with pass or flag but without reasons: { id, text, rules, body, noSave }.
export function createFlow({ onCheck, onServer, now = () => Date.now(), ...env }) {
  const info = { server: null, left: null, limit: null, resetsAt: null };
  let busyUntil = 0; // when our server's line is expected to be short enough again
  let current = null;
  let stamp = 0; // raised by every answer of a check, so an older status can't overwrite it
  let statusTimer = null, askingStatus = false, hiddenAt = null;

  /* ---------- what we know about the server ---------- */
  function changed() {
    env.clearTimeout(statusTimer);
    statusTimer = info.server === 'down' ? env.setTimeout(askStatus, STATUS_AGAIN_MS) : null;
    onServer({ ...info });
  }
  function takeCounts(body) {
    if (!('checksLeft' in body)) return;
    info.left = isNumber(body.checksLeft) ? Math.max(0, body.checksLeft) : null;
    if (isNumber(body.limit)) info.limit = body.limit;
    if (typeof body.resetsAt === 'string') info.resetsAt = body.resetsAt;
  }
  // From an answer about a check. server: what this answer says about our server, if anything.
  function learn(body, server) {
    stamp++;
    takeCounts(body);
    if (server) info.server = server;
    if (server === 'busy' && isNumber(body.waitSeconds)) busyUntil = now() + body.waitSeconds * 1000;
    changed();
  }
  async function askStatus() {
    if (askingStatus) return;
    askingStatus = true;
    const before = stamp;
    const { status, body = {} } = await request(env, '/web/status');
    askingStatus = false;
    if (stamp !== before) { changed(); return; }
    if (status === 200 && ['up', 'busy', 'down'].includes(body.server)) {
      takeCounts(body);
      info.server = body.server;
      if (body.server === 'busy' && isNumber(body.waitSeconds)) busyUntil = now() + body.waitSeconds * 1000;
    } else info.server = null; // no box: the check itself will tell
    changed();
  }

  /* ---------- one check ---------- */
  const live = (run) => run === current;
  function stop(run) {
    if (!run) return;
    env.clearTimeout(run.timer);
    env.clearTimeout(run.slowTimer);
    run.timer = run.slowTimer = null;
    run.following = false;
    if (run.asking) { const c = run.asking; run.asking = null; c.abort(); }
  }
  // Tells our server to forget a check that may still be running there.
  function drop(run, keepalive = false) {
    if (!run || !run.id || run.ended) return Promise.resolve();
    run.ended = true;
    return request(env, `/web/checks/${run.id}`, { method: 'DELETE', keepalive, timeoutMs: 5000 });
  }
  const refOf = (run) => ({ id: run.id, text: run.text, rules: run.rules, noSave: run.noSave, body: run.verdict });
  // Pass or flag is never taken away: once it is known, every problem ends in "we couldn't get the reasons".
  function missing(run, open = false) {
    stop(run);
    onCheck({ kind: 'missing', ref: run.verdict ? refOf(run) : run.fallback, open });
  }
  function trouble(run, kind, data = {}) {
    stop(run);
    if (run.verdict || run.fallback) missing(run);
    else onCheck({ kind: 'notice', notice: kind, data: { via: run.provider === 'openrouter', ...data } });
  }
  function slowLater(run) {
    if (run.slowTimer || run.slow) return;
    run.slowTimer = env.setTimeout(() => { run.slow = true; if (live(run)) checking(run); }, SLOW_AFTER_MS);
  }
  const checking = (run) => onCheck({ kind: 'checking', provider: run.provider, slow: !!run.slow });

  async function begin({ text, rules, noSave }, provider, fallback = null) {
    const old = current;
    const run = (current = { provider, text, rules, noSave: !!noSave, fallback, id: null, verdict: null, fails: 0, lastGood: now() });
    stop(old);
    checking(run);
    // An earlier check that may still be running would count against this visitor.
    await drop(old);
    if (live(run)) await send(run);
  }

  async function send(run) {
    const viaOpenRouter = run.provider === 'openrouter';
    if (viaOpenRouter) slowLater(run);
    const { failed, status, body } = await request(env, '/web/checks', { method: 'POST', timeoutMs: viaOpenRouter ? OPENROUTER_TIMEOUT_MS : OWN_TIMEOUT_MS,
      body: { text: run.text, rules: run.rules, provider: run.provider, save_text: !run.noSave } });
    if (!live(run)) {
      if (status === 202 && body.id) { run.id = body.id; drop(run); }
      return;
    }
    env.clearTimeout(run.slowTimer);
    run.slowTimer = null;
    if (failed) {
      if (failed === 'network') return trouble(run, 'offline');
      return viaOpenRouter ? openRouterFailed(run) : trouble(run, 'ours');
    }
    const { error } = body;
    if (status === 202 && !viaOpenRouter && typeof body.id === 'string') {
      learn(body, info.server === 'busy' ? undefined : 'up');
      run.id = body.id;
      run.following = true;
      return advance(run, body);
    }
    if (status === 200 && viaOpenRouter && (body.result === 'pass' || body.result === 'flag')) {
      learn(body);
      return finish(run, body);
    }
    if (status === 409 && error === 'own_server_available' && viaOpenRouter) {
      learn(body, 'up');
      return switchToOwn(run);
    }
    if (status === 503 && error === 'server_down') {
      learn(body, 'down');
      return run.fallback ? missing(run) : onCheck({ kind: 'notSent' });
    }
    if (status === 503 && error === 'busy') {
      learn(body, 'busy');
      return trouble(run, 'long', { at: clockAfter(now(), body.waitSeconds) });
    }
    learn(body);
    if (status === 429 && error === 'too_many_checks') return trouble(run, 'fast');
    if (status === 429 && error === 'too_many_open') return run.fallback ? missing(run, true) : trouble(run, 'open');
    if (status === 429 && viaOpenRouter) return usedUp(run);
    if (viaOpenRouter && (status === 502 || (status === 503 && error === 'model_unavailable'))) return openRouterFailed(run);
    if ((status === 400 || status === 413) && typeof body.message === 'string' && !run.fallback) {
      return onCheck({ kind: 'invalid', message: body.message, field: /^rules/.test(body.message) ? 'rules' : 'text' });
    }
    return trouble(run, 'ours');
  }

  // Our server is there after all: the same check, on our own server.
  function switchToOwn(run) {
    run.provider = 'own';
    run.slow = false;
    checking(run);
    return send(run);
  }
  // The answer names the limit, not how our server is, so ask.
  async function usedUp(run) {
    info.left = 0;
    await askStatus();
    if (!live(run)) return;
    if (info.server === 'up') return switchToOwn(run);
    if (info.server === 'down') return onCheck({ kind: 'notSent' });
    trouble(run, 'long', busyUntil > now() ? { at: clockAfter(busyUntil, 0) } : {});
  }
  async function openRouterFailed(run) {
    await askStatus();
    if (live(run)) trouble(run, 'orfail', { down: info.server === 'down' });
  }

  function finish(run, body) {
    stop(run);
    run.ended = true;
    onCheck({ kind: 'done', provider: run.provider, body, text: run.text, rules: run.rules, noSave: run.noSave });
  }

  /* ---------- following it ---------- */
  const next = (run) => { run.timer = env.setTimeout(() => read(run), POLL_MS); };

  async function read(run) {
    env.clearTimeout(run.timer);
    run.timer = null;
    const controller = (run.asking = new AbortController());
    const { failed, status, body } = await request(env, `/web/checks/${run.id}`, { controller });
    // Another check, or asked again since.
    if (!live(run) || run.asking !== controller) return;
    run.asking = null;
    if (failed === 'network') {
      if (++run.fails >= NETWORK_ERRORS) return trouble(run, 'offline');
      return next(run);
    }
    run.fails = 0;
    if (status === 404) return gone(run);
    if (status !== 200) {
      // Maybe only a hiccup.
      run.badSince ??= now();
      if (now() - run.badSince >= UNREACHABLE_MS) return trouble(run, body?.error === 'server_unreachable' || failed ? 'stopped' : 'ours');
      return next(run);
    }
    run.badSince = null;
    learn(body);
    advance(run, body);
  }

  // The check isn't there any more, although nobody here ended it.
  function gone(run, error) {
    run.ended = true;
    if (now() - run.lastGood >= DROPPED_AFTER_MS) return trouble(run, 'lost');
    if (error === 'left') return trouble(run, 'left');
    return trouble(run, error === 'check_expired' ? 'ours' : 'stopped');
  }

  function advance(run, body) {
    if (body.state === 'failed') {
      if (['server_stopped', 'check_expired', 'left'].includes(body.error)) return gone(run, body.error);
      run.ended = true;
      return trouble(run, body.error === 'too_long' ? 'toolong' : 'ours');
    }
    run.lastGood = now();
    switch (body.state) {
      case 'waiting':
        if (body.place >= 2) onCheck({ kind: 'line', place: body.place, waitSeconds: isNumber(body.waitSeconds) ? body.waitSeconds : 1 });
        else checking(run);
        return next(run);
      case 'deciding':
        slowLater(run);
        checking(run);
        return next(run);
      case 'explaining':
        env.clearTimeout(run.slowTimer);
        run.verdict = body;
        onCheck({ kind: 'reasons', ref: refOf(run) });
        return next(run);
      case 'done':
        return finish(run, body);
      case 'partial':
        run.verdict = body;
        run.ended = true;
        return missing(run);
      default:
        return trouble(run, 'ours');
    }
  }

  async function explainAgain(ref, noSave) {
    const old = current;
    const run = (current = { provider: 'own', ...ref, verdict: ref.body, fails: 0, lastGood: now() });
    stop(old);
    onCheck({ kind: 'reasons', ref });
    if (old && old.id !== ref.id) drop(old);
    const { status, body } = await request(env, `/web/checks/${ref.id}/explain`, { method: 'POST' });
    if (!live(run)) return;
    if (status) learn(body, body.error === 'server_down' ? 'down' : undefined);
    if (status === 202) { run.following = true; return advance(run, body); }
    // It isn't partial (any more): look where it is.
    if (status === 409) { run.following = true; return read(run); }
    // Our server forgot it: the whole check again. Until that has an answer, the old one is kept.
    if (status === 410 || status === 404) { run.ended = true; return begin({ ...ref, noSave: noSave || ref.noSave }, 'own', ref); }
    missing(run, status === 429);
  }

  return {
    info: () => ({ ...info }),
    askStatus,
    // The two ways to start a check. withOpenRouter only ever follows a click on a button that names OpenRouter, or
    // --openrouter; nothing in this file calls it. While our server is up, our server checks it.
    check: (input) => begin(input, 'own'),
    withOpenRouter: (input) => begin(input, info.server === 'up' ? 'own' : 'openrouter'),
    explainAgain,
    leave() {
      const run = current;
      if (!run || !run.following || run.verdict) return;
      stop(run);
      current = null;
      drop(run);
      if (run.fallback) missing(run);
      else onCheck({ kind: 'notice', notice: 'left', data: {} });
    },
    // Something else is shown now (a saved example).
    cancel() {
      const run = current;
      stop(run);
      current = null;
      drop(run);
    },
    // The page is going away. After pass or flag the check may finish.
    pageLeaves() {
      const run = current;
      if (run && run.following && !run.verdict && run.id) request(env, `/web/checks/${run.id}`, { method: 'DELETE', keepalive: true });
    },
    hidden() { hiddenAt = now(); },
    shown() {
      const away = hiddenAt === null ? 0 : now() - hiddenAt;
      hiddenAt = null;
      if (away > STATUS_AGAIN_MS) askStatus();
      const run = current;
      if (!run || !run.following) return;
      // The clocks stood still while the page slept.
      run.badSince = null;
      if (run.asking) { const c = run.asking; run.asking = null; c.abort(); }
      read(run);
    },
  };
}

/* ---------- feedback ---------- */

export const feedbackProblem = ({ message, email }) => ({
  message: !message.trim() ? 'Write a message first.' : charCount(message.trim()) > MAX_MESSAGE ? `Use at most ${comma(MAX_MESSAGE)} characters.` : null,
  email: email && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || charCount(email) > MAX_EMAIL) ? "This email doesn't look right." : null,
});
export const FEEDBACK_MANY = "You've sent us a few messages already. Wait an hour, then send this one. It stays here.";
export const FEEDBACK_FAILED = "Your message wasn't sent. It's still here, so try again in a few minutes.";

// { sent: true }, { field, message } or { failed: text }.
export async function sendFeedback(env, { message, topic, email }) {
  const { status, body } = await request(env, '/web/feedback', { method: 'POST', timeoutMs: OWN_TIMEOUT_MS,
    body: { message, ...(topic ? { topic } : {}), ...(email ? { email } : {}) } });
  if (status === 201) return { sent: true };
  // Over an hour: not this visitor's limit but the one for everybody together.
  if (status === 429) return { failed: body.retryAfterSeconds > 3600 ? FEEDBACK_FAILED : FEEDBACK_MANY };
  if ((status === 400 || status === 413) && typeof body.message === 'string') return { field: /^email/.test(body.message) ? 'email' : 'message', message: body.message };
  return { failed: FEEDBACK_FAILED };
}
