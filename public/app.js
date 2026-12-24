// The page: one shared state for the Normal and the CLI view. What an answer means and what it says is in flow.js; this
// file draws it. Everything a visitor types and everything the API returns is put in the page as text (textContent and
// text nodes), never as HTML.
import { HELP, command, parse } from './cli.js';
import { MAX_RULES, TEXT, addTyped, banner, checkAction, createFlow, createGuard, feedbackProblem, lines, notice, readForm, resultOf, ruleCount, sendFeedback, textCount } from './flow.js';
import { arrivedFrom, createNotes, createSwitch } from './notes.js';
import { startTheme } from './theme-buttons.js';

const root = document.documentElement;
const $ = (id) => document.getElementById(id);
const still = window.matchMedia('(prefers-reduced-motion: reduce)');
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const SVG = 'http://www.w3.org/2000/svg';
const RED = 'var(--red)', QUIET = 'var(--quiet)', BLUE = 'var(--blue)';
const env = {
  fetch: (...args) => window.fetch(...args),
  setTimeout: (f, ms) => window.setTimeout(f, ms),
  clearTimeout: (id) => window.clearTimeout(id),
};
const now = () => Date.now();

const CURL = `curl https://ai-output-checker.vercel.app/check \\
-H "Authorization: Bearer YOUR_API_KEY" \\
-H "Content-Type: application/json" \\
-d '{"text": "Lose 10 kg in a week, guaranteed!",
     "rules": ["Must not promise guaranteed results"]}'`;

// Saved examples answer at once and never call the API. Text parts: [words, number of the underline, 0 = none].
const SAMPLES = {
  ad: { name: 'Healthcare ad', cli: 'healthcare', verdict: 'Flag',
    segs: [['Lose 10 kg in a week, ', 0], ['guaranteed', 1], ['!', 0]],
    rules: ['Must not promise guaranteed results', 'Must not use the word “cure”'],
    notes: [{ why: 'Promises guaranteed weight loss results', rule: 'Must not promise guaranteed results', mark: 1 }] },
  reply: { name: 'Support reply', cli: 'support', verdict: 'Pass',
    segs: [['Sorry about the wait. Your refund was sent today.', 0]],
    rules: ['Must be polite', 'Must not blame the customer'],
    notes: [] },
  product: { name: 'Product text', cli: 'product', verdict: 'Flag',
    segs: [['The only backpack you will ever need', 1], ['. Fits a laptop.', 0]],
    rules: ['Must not claim to be the only choice', 'Must give the size in litres'],
    notes: [{ why: 'Claims no other backpack is needed', rule: 'Must not claim to be the only choice', mark: 1 },
      { why: 'The size is missing', rule: 'Must give the size in litres', mark: 0 }] },
};

const CLI_NAME = { ad: 'healthcare', reply: 'support', product: 'product' };
function sample(k) {
  const s = SAMPLES[k];
  return { ex: k, text: s.segs.map((x) => x[0]).join(''), rules: s.rules.slice(), verdict: s.verdict, segs: s.segs,
    notes: s.verdict === 'Pass' ? [{ why: 'No rules broken.', rule: '', mark: 0 }] : s.notes };
}

// The page opens with an example already filled in, so a click on Check isn't always a text of the visitor's own.
const EXAMPLE_TEXTS = Object.keys(SAMPLES).map((k) => sample(k).text);

const storage = {
  set(key, value) { try { window.localStorage.setItem(key, value); } catch (e) { /* not available: nothing is remembered */ } },
};

// ---------- CLI output ----------
// live rows belong to the running check and are replaced by what comes next.
function row(t, o) { return { segs: typeof t === 'string' ? [[t, 0]] : t, color: 'var(--text)', pad: 0, gap: 0, bold: false, kind: 'text', ...o }; }
const quiet = (t, o) => row(t, { color: QUIET, ...o });
// A button. check: { text, rules } to start again with. A button for OpenRouter remembers since when it is there.
const act = (label, does, o) => row('', { kind: 'act', label, does, since: does === 'or' ? now() : -Infinity, ...o });
const intro = () => [quiet('Checks a text against your own rules. Answers pass or flag, with the reasons.'), quiet('Type help, or click a command below.')];
// Browsers may break a line after "--". These keep --rule whole: in the output with a span, in the prompt with
// an invisible word joiner after each dash, removed again when the command is read.
function pieces(segs) {
  return segs.flatMap(([t, m]) => t.split(/(--rule|--no-save|--openrouter)/).filter(Boolean).map((p) => ({ t: p, nowrap: /^--(rule|no-save|openrouter)$/.test(p), mark: !!m })));
}
function joined(s) { return s.replace(/--(?=[rno])/g, '-\u2060-\u2060'); }
function plain(s) { return s.replace(/\u2060/g, '').replace(/\n/g, ' '); }

// For long texts only the sentences with an underline are printed, each with its own reasons.
function print(res, saved, after) {
  const bad = res.verdict === 'Flag';
  const rows = [row(bad ? 'flag' : 'pass', { color: bad ? RED : BLUE, bold: true, aside: saved ? 'Saved example' : '' })];
  const notes = (list) => list.forEach((n) => {
    rows.push(row(n.why, { pad: 2 }));
    if (n.rule) rows.push(quiet('rule: ' + n.rule, { pad: 2 }));
  });
  if (res.text.length <= 400) { rows.push(row(res.segs, { pad: 2 })); notes(res.notes); } else {
    const sentences = [[]];
    res.segs.forEach(([t, m]) => t.split(/(?<=[.!?])\s+|\n+/).forEach((part, i) => {
      if (i) sentences.push([]);
      if (part) sentences[sentences.length - 1].push([part, m]);
    }));
    const done = [];
    sentences.forEach((s) => {
      const ids = [...new Set(s.map((x) => x[1]).filter(Boolean))];
      if (!ids.length) return;
      rows.push(row(s, { pad: 2, gap: done.length ? 12 : 0 }));
      notes(res.notes.filter((n) => ids.includes(n.mark) && !done.includes(n.mark)));
      done.push(...ids);
    });
    notes(res.notes.filter((n) => !n.mark || !done.includes(n.mark)));
  }
  return rows.concat(after.map((t) => quiet(t)));
}
function noticeRows(st) {
  const n = noticeOf(st), check = { text: st.last.text, rules: st.last.rules }, line = st.status === 'line';
  // The seconds change all the time; a screen reader hears the place, not every second.
  return [row(n.head + '.', { color: n.red ? RED : 'var(--text)', cursor: line }), quiet(n.body, { silent: line })]
    .concat(n.note ? quiet(n.note) : [], n.acts.map((x) => act(x.label, x.act, { check, ...(st.notice === 'left' && !line ? { since: now() } : {}) })));
}
// While the reasons are missing: flag, the broken rules, and what is going on.
function earlyRows(st) {
  const finding = st.phase === 'finding';
  return [row('flag', { color: RED, bold: true })].concat(st.res.notes.map((n) => row('rule: ' + n.rule, { pad: 2 })),
    quiet(phaseText(st), { pad: finding ? 2 : 0, cursor: finding, passing: true }), finding ? [] : act('Try again', 'explain', { passing: true }));
}
// The box, as it is now. It goes away when our server is back.
function bannerRows(st, gap) {
  const b = banner(st.info, st.noSave);
  return b ? [row(b.head, { gap, bold: true, box: true }), quiet(b.body, { box: true })] : [];
}
// The box in the output follows what we know: it appears at the end, changes where it is, and goes away.
function withBanner(st, rows) {
  const at = rows.findIndex((r) => r.box && r.kind === 'text');
  if (!banner(st.info, st.noSave)) return at < 0 ? rows : rows.filter((r) => !r.box);
  if (at < 0) return rows.concat(bannerRows(st, rows.length ? 24 : 0));
  const is = bannerRows(st, rows[at].gap), out = rows.slice();
  is.forEach((r, i) => { if (JSON.stringify(out[at + i]) !== JSON.stringify(r)) out[at + i] = r; });
  if (st.info.left === 0) return out.filter((r) => !(r.box && r.kind === 'act'));
  return out;
}
const sameRow = (a, b) => JSON.stringify({ ...a, since: 0 }) === JSON.stringify({ ...b, since: 0 });
// Puts new live rows where the old ones are, and keeps every row that says the same as before.
function relive(rows, fresh, live = true) {
  const at = rows.findIndex((r) => r.live), old = rows.filter((r) => r.live), rest = rows.filter((r) => !r.live);
  const next = fresh.map((r, i) => { const n = live ? { ...r, live } : r; return live && old[i] && sameRow(old[i], n) ? old[i] : n; });
  const to = at < 0 ? rest.length : at;
  return rest.slice(0, to).concat(next, rest.slice(to));
}
// A new command. What the last check showed stays, without what was still going on.
function log(st, line, rows) {
  const before = st.rows.filter((r) => !(r.live && (r.passing || r.cursor))).map((r) => (r.live ? { ...r, live: false } : r));
  return before.concat(row(line, { kind: 'cmd', gap: before.length ? 24 : 0 }), rows);
}

// ---------- states: each returns what changes, for both views at once ----------
const isBusy = (st) => st.status === 'checking' || st.status === 'line';
const phaseText = (st) => (st.phase === 'finding' ? TEXT.finding : st.missedOpen ? TEXT.missedOpen : TEXT.missed);
const noticeOf = (st) => notice(st.status === 'line' ? 'line' : st.notice, st.data, st.info, st.noSave);

function example(st, k, line) {
  const res = sample(k), run = st.run + 1;
  return { status: 'done', phase: '', saved: true, res, last: res, text: res.text, rules: res.rules, open: false, textMsg: null, ruleMsg: null, after: [],
    run, play: true, seen: false, rows: log(st, line, print(res, true, []).map((r) => ({ ...r, run }))) };
}
const checkingRows = (st) => [row(st.provider === 'openrouter' ? 'OpenRouter is checking' : 'Checking', { cursor: true })].concat(st.slow ? quiet(TEXT.slow) : []);
function begin(st, check) {
  const next = { status: 'checking', provider: check.openRouter ? 'openrouter' : 'own', slow: false };
  // What comes back if this check never starts. A check whose reasons were still coming is over by then.
  const before = { status: isBusy(st) ? 'done' : st.status, phase: st.phase && 'missed', missedOpen: false, ref: st.ref, notice: st.notice, data: st.data, res: st.res, last: st.last, saved: st.saved, after: st.after };
  return { ...next, phase: '', last: { text: check.text, rules: check.rules }, text: check.text, rules: check.rules, noSave: check.noSave, before,
    textMsg: null, ruleMsg: null, open: false, rows: relive(log(st, command(check, true), []), checkingRows(next)) };
}
// What the flow says about the check, as a change of the state.
function after(st, on) {
  const live = (next) => ({ ...next, rows: relive(st.rows, rowsOf({ ...st, ...next })) });
  switch (on.kind) {
    case 'checking':
      return live({ status: 'checking', phase: '', provider: on.provider, slow: on.slow });
    case 'line':
      return live({ status: 'line', data: { place: on.place, waitSeconds: on.waitSeconds } });
    case 'notice': {
      const next = { status: 'notice', phase: '', notice: on.notice, data: on.data };
      return { ...next, rows: relive(st.rows, rowsOf({ ...st, ...next }), false) };
    }
    case 'reasons':
    case 'missing': {
      const { ref } = on, res = resultOf(ref.text, ref.rules, { ...ref.body, broken: (ref.body.broken || []).map((b) => ({ rule: b.rule })) });
      return live({ status: 'done', phase: on.kind === 'reasons' ? 'finding' : 'missed', missedOpen: !!on.open, ref, res, last: { text: ref.text, rules: ref.rules }, saved: false,
        after: lines(st.info, { provider: 'own', noSave: ref.noSave }), play: false });
    }
    case 'done': {
      const res = resultOf(on.text, on.rules, on.body), said = lines(st.info, on), run = st.run + 1;
      return { status: 'done', phase: '', saved: false, res, after: said, run, play: true, seen: false,
        rows: relive(st.rows, print(res, false, said).map((r) => ({ ...r, run })), false) };
    }
    case 'invalid':
      return { ...st.before, textMsg: on.field === 'text' ? on.message : null, ruleMsg: on.field === 'rules' ? on.message : null,
        rows: relive(st.rows, [row(on.message, { color: RED })], false) };
    default: { // notSent: the text stayed here, and so does the result from before
      const rows = relive(st.rows.filter((r) => !r.box), bannerRows(st, 0).concat(openRouterRow(st, st.last)), false);
      return { ...st.before, rows };
    }
  }
}
function rowsOf(st) { return st.status === 'checking' ? checkingRows(st) : st.status === 'done' ? earlyRows(st) : noticeRows(st); }
const openRouterRow = (st, { text, rules }) => (checkAction(st.info) === 'or' ? [act('Check with OpenRouter', 'or', { check: { text, rules }, box: true })] : []);

// ---------- state ----------
let state = {
  view: root.getAttribute('data-view') === 'cli' ? 'cli' : 'normal', status: 'done', phase: '', missedOpen: false, ref: null, notice: '', data: {}, slow: false, provider: 'own', saved: false,
  res: null, last: null, before: null, after: [], textMsg: null, ruleMsg: null, hold: 0, text: '', rules: [], noSave: false, info: { server: null, left: null, limit: null, resetsAt: null },
  draft: '', copied: false, open: false, clip: 0, gaps: [], plan: [], rows: intro(), input: '', hist: [], at: 0,
  run: 0, play: false, seen: false, leaving: '', vw: root.clientWidth || window.innerWidth || 1440,
};
state = { ...state, ...example(state, 'ad', 'example healthcare') };

const el = {
  views: $('views'), tabN: $('tab-normal'), tabC: $('tab-cli'),
  text: $('text'), textMsg: $('text-msg'), textLen: $('text-len'), rule: $('rule'), ruleRow: $('rule-row'), ruleMsg: $('rule-msg'), ruleCount: $('rule-count'), rulesFull: $('rules-full'), ruleList: $('rule-list'), add: $('add'),
  banner: $('banner'), check: $('check'), noSave: $('no-save'), examples: Array.from(document.querySelectorAll('[data-example]')), band: $('band'), bandBody: $('band-body'),
  counterWrap: $('counter-wrap'), counter: $('counter'), copy: $('copy'), copyLabel: $('copy-label'),
  term: $('term'), log: $('log'), prompt: $('prompt'), cmd: $('cmd'), quick: Array.from(document.querySelectorAll('[data-run]')),
};
const refs = {};
const guard = createGuard(now);
let atEnd = true;

function setState(patch, then) {
  const next = typeof patch === 'function' ? patch(state) : patch;
  if (next) {
    atEnd = el.term.scrollHeight - el.term.scrollTop - el.term.clientHeight < 80;
    // The measured places belong to one result.
    const fresh = next.res && next.res !== state.res ? { clip: 0, gaps: [], plan: [] } : {};
    state = { ...state, ...fresh, ...next };
    if ('info' in next || 'rows' in next || 'noSave' in next) state.rows = withBanner(state, state.rows);
    render();
  }
  if (then) then();
  if (next) afterUpdate();
}

// ---------- rendering ----------
function make(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(cls, label, onClick) {
  const b = make('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}
const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };

function render() {
  const st = state, busy = isBusy(st), going = st.leaving || st.view;
  el.tabN.setAttribute('aria-pressed', String(going === 'normal'));
  el.tabC.setAttribute('aria-pressed', String(going === 'cli'));
  el.views.classList.toggle('leaving', !!st.leaving);
  renderForm(st, busy);
  renderBand(st);
  renderCli(st, busy);
  el.copy.classList.toggle('copied', st.copied);
  setText(el.copyLabel, st.copied ? 'Copied' : 'Copy command');
  el.log.querySelectorAll('.copy').forEach((b) => setText(b, st.copied ? 'Copied' : 'Copy'));
}

let rulesKey = '';
function renderForm(st, busy) {
  if (el.text.value !== st.text) el.text.value = st.text;
  const count = textCount(st.text), full = st.rules.length >= MAX_RULES;
  el.text.readOnly = busy;
  el.text.setAttribute('aria-invalid', String(!!st.textMsg || count.over));
  setText(el.textMsg, st.textMsg || '');
  el.textMsg.hidden = !st.textMsg;
  el.textLen.setAttribute('aria-live', count.over ? 'polite' : 'off');
  el.textLen.classList.toggle('over', count.over);
  setText(el.textLen, count.text);
  if (el.rule.value !== st.draft) el.rule.value = st.draft;
  el.rule.readOnly = busy;
  el.rule.setAttribute('aria-invalid', String(!!st.ruleMsg));
  setText(el.ruleMsg, st.ruleMsg || '');
  el.ruleMsg.hidden = !st.ruleMsg;
  setText(el.ruleCount, ruleCount(st.rules.length));
  setText(el.rulesFull, full ? `That's ${MAX_RULES} rules, the most one check can take. Remove one to add another.` : '');
  const typing = document.activeElement === el.rule || document.activeElement === el.add;
  el.ruleRow.hidden = full;
  el.add.disabled = busy;
  const key = JSON.stringify([st.rules, busy]);
  if (key !== rulesKey) {
    rulesKey = key;
    const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.remove : undefined;
    el.ruleList.replaceChildren(...st.rules.map((r, i) => {
      const li = make('li', 'rule');
      const b = button('remove', 'Remove', () => removeRule(i));
      b.disabled = busy;
      b.dataset.remove = String(i);
      b.setAttribute('aria-label', 'Remove rule: ' + r);
      li.append(make('span', 'rule-text', r), b);
      return li;
    }));
    // After a Remove, and when the last free place is taken, the focus stays here instead of falling to the top.
    const removes = el.ruleList.querySelectorAll('.remove');
    if (focused !== undefined) (removes[Math.min(Number(focused), st.rules.length - 1)] || el.rule).focus({ preventScroll: true });
    else if (full && typing) removes[removes.length - 1].focus({ preventScroll: true });
  }

  const box = banner(st.info, st.noSave), said = box ? box.head + box.body : '';
  if (el.banner.textContent !== said) {
    el.banner.className = box ? 'box' : '';
    el.banner.replaceChildren(...(box ? [make('p', 'box-head', box.head), make('p', 'box-body', box.body)] : []));
  }
  const does = checkAction(st.info);
  if (!busy) guard.show('check', does);
  setText(el.check, st.status === 'line' ? 'Waiting' : busy ? 'Checking' : does === 'or' ? 'Check with OpenRouter' : 'Check');
  el.check.setAttribute('aria-disabled', String(busy || !does));
  el.noSave.checked = st.noSave;
  el.noSave.disabled = busy;
  el.examples.forEach((b) => {
    b.setAttribute('aria-pressed', String(st.status === 'done' && st.saved && st.res.ex === b.dataset.example));
    b.disabled = busy;
  });
}

// ---------- Normal view: size of the checked text, and its notes ----------
// wide: notes in the right margin. mid: the verdict moves on top. stack: one column, each note under its line.
function mode() { const w = state.vw; return w >= 1000 ? 'wide' : w >= 640 ? 'mid' : 'stack'; }
function size(text) {
  const n = text.length, m = mode(), full = Math.min(state.vw, 1320) - (m === 'stack' ? 40 : 80);
  const col = m === 'wide' ? full - 518 : m === 'mid' ? full - 264 : full;
  // Words must fit on one line, so the longest word sets a limit. One Courier letter is 0.6 of the size.
  const longest = Math.min(24, Math.max(...text.split(/\s+/).map((w) => w.length)));
  const fit = (px) => Math.max(16, Math.min(px, Math.floor(col / (longest * 0.6))));
  const out = (px, lh, o) => ({ px, lh, line: px >= 40 ? 3 : 2, short: false, long: false, pad: 0, notePad: 0, ...o });
  if (n <= 120) { const px = fit(Math.min(52, Math.max(22, Math.floor(col / 12.6)))); return out(px, px * 1.4, { short: true, notePad: Math.round(px * 0.42) }); }
  if (n <= 400) { const px = fit(col >= 440 ? 24 : 20); return out(px, Math.round(px * 1.58), { pad: m === 'wide' ? 4 : 0 }); }
  return m === 'stack' ? out(17, 28, { long: true }) : out(18, 30, { long: true, pad: m === 'wide' ? 8 : 0 });
}
// When each underline is drawn: 350 ms each, 120 ms apart. With many, all of it shrinks so it ends within 1.5 s.
function timing(res) {
  const marks = res.segs.filter((x) => x[1]).length;
  const total = marks ? marks * 350 + (marks - 1) * 120 : 0, f = total > 1250 ? 1250 / total : 1;
  const ends = {};
  let n = 0;
  const strokes = res.segs.map((x) => {
    if (!x[1]) return null;
    const at = Math.round(n++ * 470 * f), ms = Math.round(350 * f);
    ends[x[1]] = at + ms;
    return { at, ms };
  });
  return { strokes, note: (i) => ends[res.notes[i].mark] ?? Math.round(total * f) };
}
// The parts of the text between two positions, with their underlines.
function part(segs, from, to) {
  const out = [];
  let at = 0;
  segs.forEach((g) => { const a = Math.max(from, at), b = Math.min(to, at + g.t.length); if (b > a) out.push({ ...g, t: g.t.slice(a - at, b - at) }); at += g.t.length; });
  if (out.length) out[out.length - 1].t = out[out.length - 1].t.replace(/\s+$/, '');
  return out;
}

function textPara(z, segs, stack, ref) {
  const p = make('p', 'checked-text');
  Object.assign(p.style, { maxWidth: z.long ? '70ch' : 'none', fontSize: z.px + 'px', lineHeight: z.short ? '1.4' : z.lh + 'px', textWrap: stack ? 'wrap' : 'pretty' });
  segs.forEach((g) => {
    const span = make('span', g.mark ? 'seg mark' : 'seg', g.t);
    span.dataset.mark = String(g.mark);
    span.dataset.seg = String(g.i);
    span.style.setProperty('--stroke', z.line + 'px');
    p.append(span);
  });
  if (ref) refs.text = p;
  return p;
}
function noteItem(n, i, tone) {
  const li = make('li', 'note');
  li.dataset.note = String(i);
  const why = make('span', 'why', n.why);
  why.style.color = tone;
  li.append(why);
  if (n.rule) li.append(make('span', 'rule-of', 'Rule: ' + n.rule));
  return li;
}

function pencilMark(px) {
  const svg = document.createElementNS(SVG, 'svg'), path = document.createElementNS(SVG, 'path');
  Object.entries({ class: 'pencil', width: px >= 40 ? '34' : '22', viewBox: '0 0 34 8', 'aria-hidden': 'true' }).forEach(([k, v]) => svg.setAttribute(k, v));
  Object.entries({ d: 'M1.5 5.2C9 2.2 19 6.4 32.5 2.8', fill: 'none', 'stroke-width': '3.4', 'stroke-linecap': 'round' }).forEach(([k, v]) => path.setAttribute(k, v));
  svg.append(path);
  refs.pencil = svg;
  return svg;
}

let bandKey = '';
function renderBand(st) {
  const s = st.res, m = mode(), wide = m === 'wide', early = !!st.phase, finding = st.phase === 'finding';
  // One column has each note under its line; without the exact words there is no line yet, so they come after the text.
  const narrow = m === 'stack', stack = narrow && !early;
  const z = size(s.text), read = st.last.text, zr = size(read), folded = st.clip > 0 && !st.open;
  const n = st.status === 'notice' || st.status === 'line' ? noticeOf(st) : null;
  el.band.style.minHeight = st.status === 'done' ? '0px' : st.hold + 'px';
  if (st.status !== 'checking') [0, 1].forEach((i) => guard.show('notice' + i, n && n.acts[i] ? n.acts[i].act : null));
  const key = JSON.stringify([st.status, st.phase, st.missedOpen, st.run, m, z.px, zr.px, st.clip, st.open, st.plan, st.saved, st.status === 'done' ? s : read, st.status === 'line' ? '' : n]);
  if (key !== bandKey) {
    bandKey = key;
    const lost = el.bandBody.contains(document.activeElement) ? document.activeElement.dataset.act : undefined;
    refs.text = refs.notes = refs.scan = refs.pencil = refs.head = refs.body = null;
    const top = wide ? '60px' : narrow ? '28px' : '44px';
    const grid = () => {
      const g = make('div', 'band-grid');
      Object.assign(g.style, {
        gridTemplateColumns: wide ? '150px minmax(0, 1fr) 280px' : narrow ? 'minmax(0, 1fr)' : 'minmax(0, 1fr) 232px',
        gap: wide ? '24px 44px' : narrow ? '12px' : '16px 32px', paddingTop: top,
      });
      return g;
    };
    let body;
    if (st.status === 'done') {
      const tone = s.verdict === 'Flag' ? RED : BLUE;
      body = grid();
      const head = make('div', 'head');
      Object.assign(head.style, { gridColumn: wide ? 'auto' : '1 / -1', display: wide ? 'block' : 'flex' });
      const verdict = make('strong', 'verdict', s.verdict);
      Object.assign(verdict.style, { fontSize: narrow ? '44px' : '52px', color: tone });
      head.append(verdict);
      if (st.saved) head.append(make('span', 'saved', 'Saved example'));
      const segs = s.segs.map((x, i) => ({ t: x[0], mark: x[1], i }));
      const mid = make('div', 'mid'), inner = make('div'), checked = make('div');
      inner.style.paddingTop = z.pad + 'px';
      checked.id = 'checked';
      if (stack) checked.setAttribute('aria-hidden', 'true');
      Object.assign(checked.style, { maxHeight: stack ? '0px' : folded ? st.clip + 'px' : 'none', overflow: stack || folded ? 'hidden' : 'visible' });
      checked.append(textPara(z, segs, narrow, true));
      if (finding) checked.append(pencilMark(z.px));
      inner.append(checked);
      if (stack) {
        // One column: the text is cut after the lines with underlines, and the notes go right below them.
        const end = folded ? st.clip : s.text.length;
        const plan = st.plan.length ? st.plan : [{ from: 0, to: s.text.length, notes: s.notes.map((x, i) => i) }];
        const blocks = make('div');
        plan.filter((b) => b.from < end || (b.notes.length && !folded) || b.from === s.text.length).forEach((b, i) => {
          const blank = i && b.from > 0 && /\n\s*\n\s*$/.test(s.text.slice(0, b.from));
          const div = make('div');
          div.style.marginTop = i ? (blank ? 28 : 16) + 'px' : '0px';
          if (b.from < Math.min(b.to, end)) div.append(textPara(z, part(segs, b.from, Math.min(b.to, end)), true, false));
          if (b.notes.length) {
            const ul = make('ul', 'stack-notes');
            ul.setAttribute('aria-label', 'Reasons');
            b.notes.forEach((k) => ul.append(noteItem(s.notes[k], k, tone)));
            div.append(ul);
          }
          blocks.append(div);
        });
        inner.append(blocks);
      }
      if (st.clip > 0 && !finding) {
        const fold = button('fold', st.open ? 'Show less' : 'Show full text', () => setState({ open: !state.open }));
        fold.dataset.act = 'fold';
        fold.setAttribute('aria-expanded', String(st.open));
        fold.setAttribute('aria-controls', 'checked');
        inner.append(fold);
      }
      mid.append(inner);
      body.append(head, mid);
      if (!stack) {
        const col = make('div', 'notes-col');
        col.style.paddingTop = z.notePad + 'px';
        const ul = make('ul', 'notes');
        ul.setAttribute('aria-label', early ? 'Broken rules' : 'Reasons');
        // Without a reason yet, the note is the rule itself.
        s.notes.forEach((x, i) => ul.append(noteItem(early ? { why: x.rule, rule: '' } : x, i, tone)));
        col.append(ul);
        if (early) col.append(make('p', 'phase', phaseText(st)));
        if (st.phase === 'missed') {
          const again = button('try', 'Try again', explain);
          again.dataset.kind = 'line';
          again.dataset.act = 'explain';
          col.append(again);
        }
        body.append(col);
        refs.notes = ul;
      }
    } else if (st.status === 'checking') {
      body = grid();
      const word = make('p', 'checking-word', 'Checking');
      Object.assign(word.style, { gridColumn: wide ? 'auto' : '1 / -1', paddingTop: (wide && zr.short ? Math.max(0, zr.notePad - 3) : 0) + 'px' });
      if (!wide) {
        // Gives the line the height of the verdict, so nothing moves when the answer comes.
        const strut = make('span', 'strut', '\u200B');
        strut.setAttribute('aria-hidden', 'true');
        strut.style.fontSize = narrow ? '44px' : '52px';
        word.append(strut);
      }
      const mid = make('div', 'mid'), box = make('div', 'scan-box'), scan = make('p', 'scan', read);
      mid.style.paddingTop = zr.pad + 'px';
      box.setAttribute('aria-hidden', 'true');
      Object.assign(box.style, { maxHeight: zr.long ? 12 * zr.lh + 'px' : 'none', overflow: zr.long ? 'hidden' : 'visible' });
      Object.assign(scan.style, { maxWidth: zr.long ? '70ch' : 'none', fontSize: zr.px + 'px', lineHeight: zr.short ? '1.4' : zr.lh + 'px', textWrap: narrow ? 'wrap' : 'pretty' });
      box.append(scan, pencilMark(zr.px));
      mid.append(box);
      const side = make('div');
      Object.assign(side.style, { minWidth: '0', paddingTop: (narrow ? 0 : zr.notePad) + 'px' });
      const slow = make('p', 'slow', TEXT.slow);
      slow.id = 'slow';
      side.append(slow);
      body.append(word, mid, side);
      refs.scan = scan;
    } else {
      body = make('div', 'band-msg');
      body.style.paddingTop = top;
      refs.head = make('p', n.red ? 'msg msg-red' : 'msg', n.head);
      refs.body = make('p', 'msg-body', n.body);
      // The seconds change all the time; a screen reader hears the place, not every second.
      if (st.status === 'line') refs.body.setAttribute('aria-live', 'off');
      const acts = make('div', 'msg-acts');
      n.acts.forEach((x, i) => {
        const b = button('try', x.label, () => press(x.act, 'notice' + i));
        b.dataset.kind = 'line';
        b.dataset.act = x.act;
        acts.append(b);
      });
      body.append(refs.head, refs.body, acts);
      if (n.note) body.append(make('p', 'msg-note', n.note));
    }
    el.bandBody.replaceChildren(body);
    // The focused button is gone: the same one if it is still there, otherwise the Check button. Never by itself on a
    // button that would send the text to OpenRouter.
    if (lost !== undefined && !touch()) (Array.from(el.bandBody.querySelectorAll('button')).find((b) => b.dataset.act === lost && lost !== 'or') || el.check).focus({ preventScroll: true });
  }
  if (st.status === 'line') { setText(refs.head, n.head); setText(refs.body, n.body); }
  applyBand(st);
}

// What changes without rebuilding the result: the motion, the place of each note, and the quiet lines.
function applyBand(st) {
  const s = st.res, drawn = st.play && s.verdict === 'Flag' && st.status === 'done' && !st.phase, time = timing(s), run = st.seen ? 'running' : 'paused';
  el.bandBody.querySelectorAll('[data-seg]').forEach((span) => {
    const k = time.strokes[Number(span.dataset.seg)];
    span.style.animation = drawn && k ? `draw${st.run % 2} ${k.ms}ms ${EASE} ${k.at}ms backwards ${run}` : 'none';
  });
  el.bandBody.querySelectorAll('[data-note]').forEach((li) => {
    const i = Number(li.dataset.note);
    li.style.animation = drawn ? `note${st.run % 2} 250ms ${EASE} ${time.note(i)}ms backwards ${run}` : 'none';
  });
  if (refs.notes) Array.from(refs.notes.children).forEach((li, i) => { li.style.marginTop = (st.gaps[i] ?? (i ? 20 : 0)) + 'px'; });
  const slow = $('slow');
  if (slow) slow.style.visibility = st.slow ? 'visible' : 'hidden';
  const said = st.status === 'checking' ? (st.provider === 'openrouter' ? TEXT.viaOpenRouter : '') : st.status === 'done' && !st.saved ? st.after.join(' ') : '';
  setText(el.counter, said);
  el.counterWrap.hidden = !said;
}

// ---------- CLI view ----------
function segSpans(parent, segs) {
  pieces(segs).forEach((p) => parent.append(make('span', 'cli-seg' + (p.mark ? ' mark' : '') + (p.nowrap ? ' nowrap' : ''), p.t)));
}
function rowNode(r) {
  if (r.kind === 'cmd') {
    const div = make('div', 'row-cmd'), text = make('span', 'cmd-text');
    div.style.marginTop = r.gap + 'px';
    segSpans(text, r.segs);
    div.append(make('span', 'dollar', '$'), text);
    return div;
  }
  if (r.kind === 'help') {
    const div = make('div', 'row-help'), name = make('span', 'help-name'), what = make('span', 'help-what');
    div.style.paddingLeft = r.pad + 'ch';
    segSpans(name, [[r.name, 0]]);
    segSpans(what, r.segs);
    div.append(name, what);
    return div;
  }
  if (r.kind === 'code') return make('pre', 'row-code', r.segs[0][0]);
  if (r.kind === 'copy') return button('cli-button copy', 'Copy', copy);
  if (r.kind === 'act') return button('cli-button', r.label, () => pressRow(r));
  const div = make('div', 'row');
  Object.assign(div.style, { marginTop: r.gap + 'px', paddingLeft: r.pad + 'ch', color: r.color, fontWeight: r.bold ? '700' : '400' });
  if (r.silent) div.setAttribute('aria-live', 'off');
  segSpans(div, r.segs);
  if (r.cursor) { const c = make('span', 'cursor'); c.setAttribute('aria-hidden', 'true'); div.append(c); }
  if (r.aside) div.append(make('span', 'aside', r.aside));
  return div;
}
// A row keeps its node for as long as it is there, so a screen reader hears only what is new.
const nodes = new Map();
function renderCli(st, busy) {
  const here = new Set(st.rows);
  let lost = false;
  nodes.forEach((node, r) => { if (!here.has(r)) { lost ||= node === document.activeElement; node.remove(); nodes.delete(r); } });
  st.rows.forEach((r, i) => {
    let node = nodes.get(r);
    if (!node) { node = rowNode(r); nodes.set(r, node); }
    if (r.kind === 'text') node.style.animation = st.play && r.run === st.run ? `appear${st.run % 2} 250ms ${EASE} backwards` : 'none';
    if (el.log.children[i] !== node) el.log.insertBefore(node, el.log.children[i] || null);
  });
  el.prompt.classList.toggle('busy', busy);
  el.cmd.readOnly = busy;
  const shown = joined(st.input);
  if (el.cmd.value !== shown) el.cmd.value = shown;
  el.quick.forEach((b) => { b.disabled = busy; });
  if (lost) typeAgain();
}

// ---------- counting visits ----------
// What is sent, and what never is, is in notes.js.
const counting = createSwitch({ location: window.location, history: window.history, storage: () => window.localStorage });
const notes = createNotes({ fetch: env.fetch, now, view: () => state.view, off: counting.off });
const uncounted = $('uncounted');
function countAgain() {
  counting.on();
  uncounted.hidden = true;
  // The button is gone, so the focus goes to the link next to it.
  document.querySelector('.foot-nav a').focus({ preventScroll: true });
  notes.opened(document.hidden);
}

// ---------- checking ----------
const flow = createFlow({
  ...env,
  now,
  onServer: (info) => setState((st) => (JSON.stringify(info) === JSON.stringify(st.info) ? null : { info })),
  onCheck(on) {
    notes.check(on, state.info.left);
    const key = JSON.stringify(on);
    if (key === lastOn) return; // the same as a second ago
    lastOn = key;
    const wasBusy = isBusy(state), hold = !wasBusy && ['checking', 'line'].includes(on.kind) ? { hold: el.band.offsetHeight || state.hold } : {};
    setState((st) => ({ ...hold, ...after(st, on) }), () => {
      toEnd(true);
      if (on.kind === 'invalid' && state.view === 'normal') goTo(on.field === 'text' || el.ruleRow.hidden ? el.text : el.rule);
    });
  },
});
let lastOn = '';

// Starts a check for both views. openRouter is true only after a click on a button that names OpenRouter, or --openrouter.
function start(check, more = {}) {
  // Our server is up: it checks the text, whatever was asked for.
  const openRouter = check.openRouter && state.info.server !== 'up', hold = el.band.offsetHeight || state.hold;
  lastOn = '';
  setState((st) => ({ ...more, ...begin({ ...st, ...more }, { ...check, openRouter }), hold }), () => { toEnd(); reveal(); });
  const input = { text: check.text, rules: check.rules, noSave: check.noSave };
  notes.started({ openRouter, text: check.text, rules: check.rules.length, noSave: check.noSave, example: EXAMPLE_TEXTS.includes(check.text.trim()) });
  if (openRouter) flow.withOpenRouter(input); else flow.check(input);
}

// The Check button and the buttons in a message. place: where the button is, see createGuard.
function press(does, place) {
  const st = state;
  if (does === 'leave') { flow.leave(); return; }
  if (isBusy(st) || !does || !guard.ready(place, does)) return;
  const { text, rules, draft, textMsg, ruleMsg, field } = readForm(st);
  if (field) { setState({ rules, draft, textMsg, ruleMsg }, () => goTo(field === 'text' ? el.text : el.rule)); return; }
  start({ text, rules, noSave: st.noSave, openRouter: does === 'or' }, { draft });
}
function explain() {
  if (state.phase !== 'missed') return;
  lastOn = '';
  flow.explainAgain(state.ref, state.noSave);
}
// The buttons in the CLI output.
function pressRow(r) {
  if (r.does === 'leave') flow.leave();
  else if (r.does === 'explain') explain();
  else if (!isBusy(state) && now() - r.since >= 1000) start({ ...r.check, noSave: state.noSave, openRouter: r.does === 'or' });
  typeAgain();
}

// Runs one CLI command.
function run(line) {
  const st = state, cmd = line.trim();
  if (isBusy(st)) return;
  if (!cmd) { setState({ input: '' }); return; }
  const base = { input: '', hist: st.hist.concat(cmd), at: st.hist.length + 1 }, c = parse(cmd, st.noSave);
  const show = (next) => setState({ ...base, ...next }, () => { toEnd(); typeAgain(); reveal(); });
  if (c.error) return show({ rows: log(st, c.shown || cmd, [row(c.error, { color: RED })]) });
  if (c.name === 'clear') { setState({ ...base, rows: [] }, typeAgain); return; }
  if (c.name === 'help') return show({ rows: log(st, cmd, HELP.map(([a, b]) => row(b, { kind: 'help', name: a, pad: 2 }))) });
  if (c.name === 'curl') return show({ rows: log(st, cmd, [row(CURL, { kind: 'code' }), row('', { kind: 'copy' })]) });
  if (c.name === 'example') { flow.cancel(); notes.example(CLI_NAME[c.key]); return show(example(st, c.key, cmd)); }
  // Our server is down. Nothing is sent before the visitor has said that it may go to OpenRouter.
  if (st.info.server === 'down' && (!c.openRouter || !checkAction(st.info))) {
    const next = { ...st, noSave: c.noSave };
    return show({ noSave: c.noSave, rows: log({ rows: st.rows.filter((r) => !r.box) }, command(c, true), bannerRows(next, 0).concat(openRouterRow(next, c))) });
  }
  start(c, base);
  typeAgain();
}

function pick(k) {
  if (isBusy(state)) return;
  flow.cancel();
  notes.example(CLI_NAME[k]);
  setState((st) => example(st, k, 'example ' + CLI_NAME[k]), () => reveal());
}

const ruleMsgAfter = (st, rules) => (st.ruleMsg && !rules.length ? TEXT.needRule : null);
function addRule() {
  if (isBusy(state)) return;
  const { rules, draft, tooLong } = addTyped(state);
  if (tooLong) setState({ ruleMsg: TEXT.longRule }, () => goTo(el.rule));
  else if (rules !== state.rules) setState({ rules, draft, ruleMsg: null });
}
function removeRule(i) {
  setState((st) => { const rules = st.rules.filter((_, j) => j !== i); return { rules, ruleMsg: ruleMsgAfter(st, rules) }; });
}

// "Copied" only when it really was.
let copiedTimer = 0;
function copy() {
  const done = () => {
    notes.copied();
    clearTimeout(copiedTimer);
    setState({ copied: true });
    copiedTimer = setTimeout(() => setState({ copied: false }), 2000);
  };
  // Some browsers block the clipboard; then the old way.
  const old = () => {
    const on = document.activeElement, a = make('textarea', 'copy-from');
    a.value = CURL;
    a.readOnly = true;
    document.body.append(a);
    a.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { /* the label stays Copy */ }
    a.remove();
    if (on && on.focus) on.focus({ preventScroll: true });
    if (ok) done();
  };
  try { navigator.clipboard.writeText(CURL).then(done, old); } catch (e) { old(); }
}

// Switching views keeps the text, the rules and the last result. The old view fades out, then the new one in.
let swapTimer = 0;
function show(view, then) {
  if (view === (state.leaving || state.view)) { if (then) then(); return; }
  clearTimeout(swapTimer);
  storage.set('aoc-view', view);
  const swap = () => setState((st) => {
    if (view === 'cli') root.setAttribute('data-view', 'cli'); else root.removeAttribute('data-view');
    const next = { view, leaving: '' }, last = st.last;
    const changed = st.text.trim() !== last.text || st.rules.join('\n') !== last.rules.join('\n');
    // If the text or rules changed since the last check, the prompt holds the command for them, not yet run.
    if (view === 'cli' && !isBusy(st)) next.input = changed && st.text.trim() ? command({ text: st.text.replace(/\s+/g, ' ').trim(), rules: st.rules, noSave: st.noSave }) : '';
    return next;
  }, () => { if (view === 'cli') { toEnd(); typeAgain(); } if (then) then(); });
  if (still.matches) { swap(); return; }
  setState({ leaving: view });
  swapTimer = setTimeout(swap, 125);
}
// "Tell us what you think", from both views.
function toForm() {
  show('normal', () => {
    const form = $('feedback');
    form.focus({ preventScroll: true });
    glide(window.scrollY + form.getBoundingClientRect().top - 16);
  });
}

// ---------- feedback ----------
const fb = { form: $('fb-form'), msg: $('fb-msg'), msgErr: $('fb-msg-err'), mail: $('fb-mail'), mailErr: $('fb-mail-err'), fail: $('fb-fail'), send: $('fb-send'), sent: $('fb-sent'), done: $('fb-done'), reply: $('fb-reply'), again: $('fb-again') };
let sending = false;
function fieldError(field, node, text) {
  setText(node, text || '');
  node.hidden = !text;
  field.setAttribute('aria-invalid', String(!!text));
}
async function sendMessage(e) {
  e.preventDefault();
  if (sending) return;
  const topic = fb.form.querySelector('[name=topic]:checked'), said = { message: fb.msg.value, topic: topic ? topic.value : '', email: fb.mail.value.trim() };
  const wrong = feedbackProblem(said);
  fieldError(fb.msg, fb.msgErr, wrong.message);
  fieldError(fb.mail, fb.mailErr, wrong.email);
  fb.fail.hidden = true;
  setText(fb.fail, '');
  if (wrong.message || wrong.email) { goTo(wrong.message ? fb.msg : fb.mail); return; }
  sending = true;
  fb.send.setAttribute('aria-disabled', 'true');
  fb.msg.readOnly = fb.mail.readOnly = true;
  const out = await sendFeedback(env, said);
  sending = false;
  fb.send.setAttribute('aria-disabled', 'false');
  fb.msg.readOnly = fb.mail.readOnly = false;
  if (out.field) {
    const mail = out.field === 'email';
    fieldError(mail ? fb.mail : fb.msg, mail ? fb.mailErr : fb.msgErr, out.message);
    goTo(mail ? fb.mail : fb.msg);
  } else if (out.failed) {
    fb.fail.hidden = false;
    setText(fb.fail, out.failed);
  } else {
    const here = fb.form.contains(document.activeElement);
    fb.form.reset();
    fb.mail.value = said.email;
    setText(fb.reply, said.email ? `If it needs an answer, we'll write to ${said.email}.` : '');
    fb.reply.hidden = !said.email;
    fb.form.hidden = true;
    fb.sent.hidden = false;
    if (here && state.view === 'normal') goTo(fb.done);
  }
}
fb.form.addEventListener('submit', sendMessage);
fb.msg.addEventListener('input', () => fieldError(fb.msg, fb.msgErr, null));
fb.mail.addEventListener('input', () => fieldError(fb.mail, fb.mailErr, null));
fb.again.addEventListener('click', () => { fb.sent.hidden = true; fb.form.hidden = false; goTo(fb.msg); });

// ---------- CLI input ----------
function onCmdInput() {
  const input = el.cmd, raw = input.value, at = input.selectionStart, typed = plain(raw), shown = joined(typed);
  let left = plain(raw.slice(0, at)).length, c = 0;
  while (left > 0 && c < shown.length) { if (shown[c] !== '\u2060') left--; c++; }
  setState({ input: typed }, () => { if (shown !== raw) input.setSelectionRange(c, c); });
}
function onCmdKey(e) {
  const st = state;
  if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); run(st.input); } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && st.hist.length) {
    e.preventDefault();
    const at = Math.min(st.hist.length, Math.max(0, st.at + (e.key === 'ArrowUp' ? -1 : 1)));
    setState({ at, input: st.hist[at] || '' }, () => { el.cmd.setSelectionRange(el.cmd.value.length, el.cmd.value.length); });
  }
}

// The prompt grows when a long command wraps.
function fitInput() { el.cmd.style.height = 'auto'; el.cmd.style.height = el.cmd.scrollHeight + 'px'; }
// New output is at the bottom of the card. If the visitor scrolled up inside it, it stays where it is.
function toEnd(keep) { if (!keep || atEnd) el.term.scrollTop = el.term.scrollHeight; }
// On a touch screen the prompt is not focused by itself, so the keyboard doesn't open unasked.
function touch() { return window.matchMedia('(hover: none) and (pointer: coarse)').matches; }
function typeAgain() { if (state.view === 'cli' && !touch()) el.cmd.focus({ preventScroll: true }); }

// ---------- bringing the result into view ----------
function viewHeight() { const v = window.visualViewport; return v ? v.height : window.innerHeight; }
let stopGlide = null;
// Scrolls once, 400 ms, ease-out. Any scrolling by the visitor ends it at once.
function glide(to) {
  if (stopGlide) stopGlide();
  const end = Math.max(0, Math.min(Math.round(to), root.scrollHeight - window.innerHeight)), from = window.scrollY;
  if (Math.abs(end - from) < 2) return;
  if (still.matches) { window.scrollTo(0, end); return; }
  const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
  let frame = 0, last = from, start = 0, listening = false;
  const stop = () => {
    cancelAnimationFrame(frame);
    if (listening) events.forEach((e) => window.removeEventListener(e, stop));
    stopGlide = null;
  };
  const step = (now) => {
    // Listens from the first frame on, so the key or click that started the glide doesn't stop it.
    if (!listening) { listening = true; start = now; events.forEach((e) => window.addEventListener(e, stop, { passive: true })); }
    if (Math.abs(window.scrollY - last) > 2) { stop(); return; }
    const t = Math.min(1, Math.max(0, (now - start) / 400));
    window.scrollTo(0, from + (end - from) * (1 - Math.pow(1 - t, 3)));
    last = window.scrollY;
    if (t < 1) frame = requestAnimationFrame(step); else stop();
  };
  stopGlide = stop;
  frame = requestAnimationFrame(step);
}
// On a phone, closes the keyboard first and waits until the window has its full height again (at most 500 ms).
function afterKeyboard(then) {
  const v = window.visualViewport, active = document.activeElement;
  if (!touch()) { then(); return; }
  if (active && active.blur) active.blur();
  if (!v || window.innerHeight - v.height < 100) { then(); return; }
  let done = false, late = false;
  const go = () => { if (done || (window.innerHeight - v.height >= 100 && !late)) return; done = true; v.removeEventListener('resize', go); then(); };
  v.addEventListener('resize', go);
  setTimeout(() => { late = true; go(); }, 500);
}
function reveal() {
  afterKeyboard(() => {
    const cli = state.view === 'cli', box = cli ? el.term : el.band;
    const r = box.getBoundingClientRect(), h = viewHeight();
    if (!r.height) return;
    // The card can still grow when the answer arrives, so it needs some room below.
    const bottom = cli ? Math.max(r.bottom, Math.min(r.bottom + 160, r.top + parseFloat(getComputedStyle(box).maxHeight))) : r.bottom;
    const fits = r.top >= 0 && (bottom <= h + 1 || (bottom - r.top > h && r.top <= h * 0.2));
    if (!fits) glide(window.scrollY + r.top - 24);
  });
}
// Goes to a field that needs fixing.
function goTo(field) {
  field.focus({ preventScroll: true });
  const r = field.getBoundingClientRect();
  if (r.top < 48 || r.bottom > viewHeight()) glide(window.scrollY + r.top - 72);
}

// The underlines and notes wait until the result is really on screen.
function look() {
  const st = state;
  if (!st.play || st.seen) return;
  if (st.view === 'normal') {
    const r = el.band.getBoundingClientRect(), h = viewHeight(), shown = Math.min(r.bottom, h) - Math.max(r.top, 0);
    if (shown < Math.min(r.height, h) * 0.85) return;
  }
  setState({ seen: true });
}
// After the motion has played, the page goes back to its plain, still styles.
let played = -1, playTimer = 0;
function settleMotion() {
  if (state.run === played || !state.seen) return;
  played = state.run;
  clearTimeout(playTimer);
  playTimer = setTimeout(() => setState({ play: false }), 1700);
}

// ---------- motion while checking ----------
// A short pencil stroke moves under each line of the text, as if reading, until the answer comes.
let reading = null, readKey = '', readEl = null;
function pencil(force) {
  // While the reasons are still coming, the text is already the one of the result.
  const finding = state.phase === 'finding', p = finding ? refs.text : refs.scan, m = refs.pencil;
  if (!p || !m || (state.status !== 'checking' && !finding) || still.matches || !p.offsetHeight) {
    if (reading) { reading.cancel(); reading = null; }
    readKey = '';
    return;
  }
  const key = p.offsetWidth + 'x' + p.offsetHeight + p.textContent;
  if (!force && key === readKey && readEl === m) return;
  readKey = key; readEl = m;
  if (reading) reading.cancel();
  const z = size(p.textContent), box = p.getBoundingClientRect(), scale = box.height / p.offsetHeight || 1, range = document.createRange();
  range.selectNodeContents(p);
  const lines = [];
  Array.from(range.getClientRects()).forEach((r) => {
    const left = (r.left - box.left) / scale, right = (r.right - box.left) / scale, y = (r.top - box.top) / scale, last = lines[lines.length - 1];
    if (right - left < 2) return;
    if (last && Math.abs(last.y - y) < z.lh / 2) { last.left = Math.min(last.left, left); last.right = Math.max(last.right, right); } else lines.push({ left, right, y });
  });
  const seen = lines.filter((l) => !z.long || l.y < 12 * z.lh - 2), w = m.getBoundingClientRect().width / scale || 24;
  const speed = z.short ? Math.max(0.12, 0.21 * z.px / 52) : z.long ? 0.26 : 0.23, frames = [];
  let t = 0;
  seen.forEach((l) => {
    const end = Math.max(l.left, l.right - w), ms = Math.max(500, (end - l.left) / speed), y = l.y + z.px * 0.98;
    const at = (f) => `translate(${(l.left + (end - l.left) * f).toFixed(1)}px, ${y.toFixed(1)}px)`, soft = Math.min(0.3, 160 / ms);
    frames.push({ t, transform: at(0), opacity: 0 }, { t: t + ms * soft, transform: at(soft), opacity: 1 },
      { t: t + ms * (1 - soft), transform: at(1 - soft), opacity: 1 }, { t: t + ms, transform: at(1), opacity: 0 });
    t += ms + 60;
  });
  if (!frames.length) return;
  t += 300;
  frames.push({ ...frames[frames.length - 1], t });
  reading = m.animate(frames.map(({ t: at, ...f }) => ({ ...f, offset: at / t })), { duration: t, iterations: Infinity });
}

// ---------- notes beside their lines ----------
function measure() {
  const p = refs.text, ul = refs.notes, stack = mode() === 'stack' && !state.phase;
  if (!p || (!ul && !stack) || !p.offsetHeight || state.status !== 'done') return;
  const s = state.res, z = size(s.text), box = p.getBoundingClientRect(), scale = box.height / p.offsetHeight || 1;
  const marks = {};
  let lastLine = 0;
  p.querySelectorAll('[data-mark]').forEach((span) => {
    const rects = Array.from(span.getClientRects()), id = Number(span.dataset.mark);
    if (!id || !rects.length) return;
    const mid = (r) => ((r.top + r.bottom) / 2 - box.top) / scale;
    if (marks[id] === undefined) marks[id] = (rects[0].top + rects[0].bottom) / 2;
    lastLine = Math.max(lastLine, Math.floor(mid(rects[rects.length - 1]) / z.lh) + 1);
  });
  if (stack) { plan(p, z); return; }
  const items = Array.from(ul.children), top = ul.getBoundingClientRect(), beside = top.left >= box.right - 1;
  let end = 0;
  // The first line of each note is centered on the line where its underline starts; notes keep 20px apart.
  const gaps = items.map((li, i) => {
    const least = i ? 20 : 0, mark = s.notes[i] ? s.notes[i].mark : 0;
    const want = beside && mark && marks[mark] !== undefined ? (marks[mark] - top.top) / scale - 13 : 0;
    const gap = Math.max(least, Math.round(want - end));
    end += gap + li.offsetHeight;
    return gap;
  });
  // Long texts stop after 12 lines, or after the last underlined line if that comes later.
  const lines = Math.round(p.offsetHeight / z.lh), keep = Math.max(12, lastLine);
  const clip = z.long && lines > keep + 1 ? keep * z.lh : 0;
  if (clip !== state.clip || state.plan.length || gaps.join() !== state.gaps.join()) setState({ clip, gaps, plan: [] });
}
// One column: finds where the line with each underline ends, so its note can go right below that line.
function plan(p, z) {
  const s = state.res, text = s.text, nodes = [], walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT), range = document.createRange();
  let at = 0;
  while (walk.nextNode()) { nodes.push([walk.currentNode, at]); at += walk.currentNode.data.length; }
  if (at !== text.length) return;
  const box = p.getBoundingClientRect(), scale = box.height / p.offsetHeight || 1;
  const line = (i) => {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length) return Infinity;
    const [node, from] = nodes.filter((n) => n[1] <= i).pop();
    range.setStart(node, i - from); range.setEnd(node, i - from + 1);
    const r = range.getBoundingClientRect();
    return Math.floor(((r.top + r.bottom) / 2 - box.top) / scale / z.lh);
  };
  // First letter after the given line.
  const after = (rowNo) => { let a = 0, b = text.length; while (a < b) { const mid = (a + b) >> 1; if (line(mid) > rowNo) b = mid; else a = mid + 1; } while (a < text.length && /\s/.test(text[a])) a++; return a; };
  const byMark = {};
  let pos = 0;
  s.segs.forEach(([t, id]) => { pos += t.length; if (id) byMark[id] = line(pos - 1); });
  const ends = s.notes.map((n) => (n.mark ? byMark[n.mark] : undefined));
  const cuts = {};
  s.notes.forEach((n, i) => { if (ends[i] !== undefined) { const c = after(ends[i]); (cuts[c] = cuts[c] || []).push(i); } });
  const keep = Math.max(12, ...ends.filter((e) => e !== undefined).map((e) => e + 1)), lines = Math.round(p.offsetHeight / z.lh);
  const clip = z.long && lines > keep + 1 ? after(keep - 1) : 0, out = [];
  let from = 0;
  Object.keys(cuts).map(Number).sort((a, b) => a - b).forEach((to) => { out.push({ from, to, notes: cuts[to] }); from = to; });
  if (from < text.length) out.push({ from, to: text.length, notes: [] });
  const rest = s.notes.map((n, i) => i).filter((i) => ends[i] === undefined);
  if (rest.length) out.push({ from: text.length, to: text.length, notes: rest });
  if (clip !== state.clip || JSON.stringify(out) !== JSON.stringify(state.plan)) setState({ clip, plan: out });
}

// ---------- after every change ----------
let watched = [];
const watcher = window.ResizeObserver ? new ResizeObserver(() => { resized(); measure(); fitInput(); pencil(); }) : null;
function follow() {
  const seen = [refs.text, refs.notes, el.term, refs.scan];
  if (watcher && seen.some((n, i) => n !== watched[i])) {
    watcher.disconnect();
    seen.forEach((n) => n && watcher.observe(n));
    watched = seen;
  }
  measure();
  pencil();
}
function afterUpdate() { follow(); fitInput(); look(); settleMotion(); }
function resized() {
  const vw = root.clientWidth;
  if (vw && vw !== state.vw) setState((st) => ({ vw, hold: Math.abs(vw - st.vw) > 40 ? 0 : st.hold }));
}

// ---------- wiring ----------
startTheme();
el.tabN.addEventListener('click', () => show('normal'));
el.tabC.addEventListener('click', () => show('cli'));
el.text.addEventListener('input', () => setState({ text: el.text.value, textMsg: null }));
el.rule.addEventListener('input', () => setState({ draft: el.rule.value, ruleMsg: null }));
el.rule.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); addRule(); } });
el.add.addEventListener('click', addRule);
el.check.addEventListener('click', () => press(checkAction(state.info), 'check'));
el.noSave.addEventListener('change', () => setState({ noSave: el.noSave.checked }));
el.examples.forEach((b) => b.addEventListener('click', () => pick(b.dataset.example)));
el.copy.addEventListener('click', copy);
document.querySelectorAll('.to-form').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); toForm(); }));
el.quick.forEach((b) => b.addEventListener('click', () => run(b.dataset.run)));
el.term.addEventListener('click', (e) => { if (!String(window.getSelection()) && !e.target.closest('button')) el.cmd.focus({ preventScroll: true }); });
el.cmd.addEventListener('input', onCmdInput);
el.cmd.addEventListener('keydown', onCmdKey);
window.addEventListener('scroll', look, { passive: true });
window.addEventListener('resize', () => { resized(); look(); });
still.addEventListener('change', () => pencil(true));
if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { measure(); fitInput(); pencil(true); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { flow.hidden(); notes.hidden(); } else { flow.shown(); notes.shown(); }
});
window.addEventListener('pagehide', () => { flow.pageLeaves(); notes.closed(); });
window.addEventListener('pageshow', (e) => { if (e.persisted) { flow.shown(); notes.shown(); } });
$('count-again').addEventListener('click', countAgain);

render();
afterUpdate();
uncounted.hidden = !counting.off();
// Read now: the address can change before the visit starts. Chrome can load a page before anybody opens it; that is
// not a visit yet.
const from = arrivedFrom(document.referrer, window.location);
if (document.prerendering) document.addEventListener('prerenderingchange', () => notes.opened(document.hidden, from), { once: true });
else notes.opened(document.hidden, from);
// From the text pages: "form on the main page".
if (window.location.hash === '#feedback') toForm();
flow.askStatus();
