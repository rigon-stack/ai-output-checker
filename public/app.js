// ai-output-checker web page: one shared state for the Normal and CLI views.
// Ported from the approved design. Everything a visitor types and everything the API returns is
// put in the page as text (textContent and text nodes), never as HTML.
(() => {
  'use strict';

  const root = document.documentElement;
  const $ = (id) => document.getElementById(id);
  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
  const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
  const SVG = 'http://www.w3.org/2000/svg';
  // The same limits as the API (src/limits.ts).
  const MAX_TEXT = 10000;
  const MAX_RULES = 20;
  const MAX_RULE = 500;
  const TIMEOUT_MS = 60000;
  const SLOW_AFTER_MS = 8000;

  const CURL = `curl https://ai-output-checker.vercel.app/check \\
  -H "Authorization: Bearer YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"text": "Lose 10 kg in a week, guaranteed!",
       "rules": ["Must not promise guaranteed results"]}'`;

  const TEXT = {
    counter: (left, limit) => `${left} of ${limit} free checks left today, shared by all visitors`,
    used: (time) => `Today's free checks are used up. They reset at ${time}.`,
    usedCli: 'The saved examples still work: example healthcare, support or product.',
    usedNormal: 'The saved examples still work:',
    down: "The model isn't responding right now. Try again in a few minutes.",
    slow: 'Still checking. The free model can be slow, up to 40 seconds.',
    needText: 'Add a text to check.',
    needRule: 'Add at least one rule.',
    longText: 'Use at most 10,000 characters.',
    manyRules: 'Use at most 20 rules.',
    longRule: 'Keep each rule under 500 characters.',
    cliNeedText: 'Add a text in quotes after check.',
    cliNeedRule: 'Add at least one rule with --rule.',
    noPass: 'No rules broken.',
  };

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
  const BY_CLI = { healthcare: 'ad', support: 'reply', product: 'product' };

  const storage = {
    get(key) { try { return window.localStorage.getItem(key); } catch (e) { return null; } },
    set(key, value) { try { window.localStorage.setItem(key, value); } catch (e) { /* not available: nothing is remembered */ } },
  };

  // Characters counted as Unicode code points, the same way as the API.
  function charCount(s) { let n = 0; for (const _ of s) n++; return n; }

  // ---------- results ----------
  // A result: { text, rules, verdict: 'Flag' | 'Pass', segs: [[words, mark]], notes: [{ why, rule, mark }], ex? }.
  // A note's mark is the number of its underline, or 0 when nothing in the text is underlined for it.
  function sample(k) {
    const s = SAMPLES[k];
    return { ex: k, text: s.segs.map((x) => x[0]).join(''), rules: s.rules.slice(), verdict: s.verdict, segs: s.segs,
      notes: s.verdict === 'Pass' ? [{ why: TEXT.noPass, rule: '', mark: 0 }] : s.notes };
  }

  // Turns the API's answer into a result. Each rule is underlined in one place: the first place its words appear.
  // Words of two rules that overlap are underlined once, as one piece, with both notes.
  function fromApi(text, rules, body) {
    const broken = Array.isArray(body.broken) ? body.broken : [];
    if (body.result !== 'flag' || !broken.length) {
      return { text, rules, verdict: 'Pass', segs: [[text, 0]], notes: [{ why: TEXT.noPass, rule: '', mark: 0 }] };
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

  // What is wrong with the text or the rules before sending, or null.
  function textProblem(text) {
    if (!text.trim()) return TEXT.needText;
    if (charCount(text.trim()) > MAX_TEXT) return TEXT.longText;
    return null;
  }
  function rulesProblem(rules) {
    if (!rules.length) return TEXT.needRule;
    if (rules.length > MAX_RULES) return TEXT.manyRules;
    if (rules.some((r) => charCount(r) > MAX_RULE)) return TEXT.longRule;
    return null;
  }

  // The time the free checks reset, in the visitor's own time, 24-hour.
  function resetTime(resetsAt) {
    let d = resetsAt ? new Date(resetsAt) : null;
    if (!d || Number.isNaN(d.getTime())) { d = new Date(); d.setUTCHours(24, 0, 0, 0); }
    return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
  }

  // ---------- the API ----------
  function counts(body) {
    const ok = body && typeof body === 'object';
    return {
      left: ok && typeof body.checksLeft === 'number' ? Math.max(0, body.checksLeft) : null,
      limit: ok && typeof body.limit === 'number' ? body.limit : null,
      resetsAt: ok && typeof body.resetsAt === 'string' ? body.resetsAt : null,
    };
  }

  // One check. Never throws: every way it can end is one of done, used, invalid or down.
  async function apiCheck(text, rules) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch('/web/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, rules }),
        cache: 'no-store',
        signal: controller.signal,
      });
      let body = null;
      try { body = await res.json(); } catch (e) { body = null; }
      const c = counts(body);
      if (res.ok && body && (body.result === 'pass' || body.result === 'flag')) return { kind: 'done', body, ...c };
      if (res.status === 429) return { kind: 'used', ...c };
      if ((res.status === 400 || res.status === 413) && body && typeof body.message === 'string') {
        return { kind: 'invalid', message: body.message, field: /^rules/.test(body.message) ? 'rules' : 'text', ...c };
      }
      return { kind: 'down', ...c };
    } catch (e) {
      return { kind: 'down', left: null, limit: null, resetsAt: null };
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------- CLI text ----------
  function row(t, o) { return { segs: typeof t === 'string' ? [[t, 0]] : t, color: 'var(--text)', pad: 0, gap: 0, bold: false, kind: 'text', ...o }; }
  function intro() {
    return [row('Checks a text against your own rules. Answers pass or flag, with the reasons.', { color: 'var(--quiet)' }),
      row('Type help, or click a command below.', { color: 'var(--quiet)' })];
  }
  // Browsers may break a line after "--". These keep --rule whole: in the output with a span, in the prompt with
  // an invisible word joiner after each dash, removed again when the command is read.
  function pieces(segs) {
    return segs.flatMap(([t, m]) => t.split(/(--rule)/).filter(Boolean).map((p) => ({ t: p, nowrap: p === '--rule', mark: !!m })));
  }
  function joined(s) { return s.replace(/--(?=r)/g, '-\u2060-\u2060'); }
  function plain(s) { return s.replace(/\u2060/g, '').replace(/\n/g, ' '); }
  // Splits a command into words. Quoted parts stay together. Curly quotes work too, and \" puts a quote inside.
  function words(line) {
    const out = [], ends = { '"': '"', '“': '”', "'": "'", '‘': '’' };
    let i = 0;
    while (i < line.length) {
      if (/\s/.test(line[i])) { i++; continue; }
      const end = ends[line[i]];
      let w = '';
      if (end) {
        i++;
        while (i < line.length && !(line[i] === end && (i + 1 === line.length || /\s/.test(line[i + 1])))) {
          if (line[i] === '\\' && line[i + 1] === end) i++;
          w += line[i++];
        }
        if (i >= line.length) return null;
        i++;
        out.push({ w, quoted: true });
      } else {
        while (i < line.length && !/\s/.test(line[i])) w += line[i++];
        out.push({ w, quoted: false });
      }
    }
    return out;
  }
  function command(text, rules, short) {
    const q = (s) => '"' + s.replace(/"/g, '\\"') + '"';
    const t = short && text.length > 400 ? text.slice(0, 60).trim() + '…' : text;
    return 'check ' + q(t) + rules.map((r) => ' --rule ' + q(r)).join('');
  }
  function counterText(left, limit) { return left === null || limit === null ? '' : TEXT.counter(left, limit); }
  // For long texts only the sentences with an underline are printed, each with its own reasons.
  function print(res, left, limit, saved) {
    const bad = res.verdict === 'Flag';
    const rows = [row(bad ? 'flag' : 'pass', { color: bad ? 'var(--red)' : 'var(--blue)', bold: true, aside: saved ? 'Saved example' : '' })];
    const notes = (list) => list.forEach((n) => {
      rows.push(row(n.why, { pad: 2 }));
      if (n.rule) rows.push(row('rule: ' + n.rule, { pad: 2, color: 'var(--quiet)' }));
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
    const counter = counterText(left, limit);
    if (!saved && counter) rows.push(row(counter, { color: 'var(--quiet)' }));
    return rows;
  }

  // ---------- states: each returns what changes, for both views at once ----------
  function log(st, line, rows) { return st.rows.concat(row(line, { kind: 'cmd', gap: st.rows.length ? 24 : 0 }), rows); }
  function example(st, k, line) {
    const res = sample(k);
    return { status: 'done', saved: true, res, last: res, text: res.text, rules: res.rules, open: false, textMsg: null, ruleMsg: null,
      run: st.run + 1, play: true, seen: false,
      rows: log(st, line, print(res, st.left, st.limit, true).map((r) => ({ ...r, run: st.run + 1 }))) };
  }
  function begin(st, text, rules) {
    return { text, rules, last: { text, rules }, textMsg: null, ruleMsg: null, open: false, slow: false, status: 'checking',
      before: { status: st.status, res: st.res, saved: st.saved },
      rows: log(st, command(text, rules, true), [row('Checking', { live: true, cursor: true })]) };
  }
  function slower(st) { return { slow: true, rows: st.rows.concat(row(TEXT.slow, { live: true, color: 'var(--quiet)' })) }; }
  function settle(st, out) {
    const rows = st.rows.filter((r) => !r.live);
    const c = { left: out.left, limit: out.limit ?? st.limit, resetsAt: out.resetsAt ?? st.resetsAt, slow: false };
    if (out.kind === 'done') {
      const res = fromApi(st.last.text, st.last.rules, out.body), run = st.run + 1;
      return { ...c, status: 'done', saved: false, res, run, play: true, seen: false,
        rows: rows.concat(print(res, c.left, c.limit, false).map((r) => ({ ...r, run }))) };
    }
    if (out.kind === 'used') {
      return { ...c, status: 'used', rows: rows.concat(row(TEXT.used(resetTime(c.resetsAt))), row(TEXT.usedCli, { color: 'var(--quiet)' })) };
    }
    if (out.kind === 'invalid') {
      // The API refused the input: the last result stays, and the message goes beside the field.
      const b = st.before || { status: 'done', res: st.res, saved: st.saved };
      return { ...c, status: b.status, res: b.res, saved: b.saved, textMsg: out.field === 'text' ? out.message : null,
        ruleMsg: out.field === 'rules' ? out.message : null, rows: rows.concat(row(out.message, { color: 'var(--red)' })) };
    }
    return { ...c, status: 'down',
      rows: rows.concat(row(TEXT.down, { color: 'var(--red)' }), row('', { kind: 'retry', name: command(st.last.text, st.last.rules) })) };
  }

  // Runs one CLI command and returns what changes.
  function exec(st, line) {
    const cmd = line.trim();
    if (!cmd) return { input: '' };
    const base = { input: '', hist: st.hist.concat(cmd), at: st.hist.length + 1 };
    const say = (rows) => ({ ...base, rows: st.rows.concat(row(cmd, { kind: 'cmd', gap: st.rows.length ? 24 : 0 }), rows) });
    const error = (t) => say([row(t, { color: 'var(--red)' })]);
    const ws = words(cmd);
    if (!ws) return error('Close the quote at the end.');
    const name = ws[0].w.toLowerCase(), args = ws.slice(1);
    if (name === 'clear') return { ...base, rows: [] };
    if (name === 'help') {
      return say([
        ['check "text" --rule "rule"', 'Check a text. Use --rule more than once for more rules.'],
        ['example healthcare', 'Run an example. Also: support, product.'],
        ['curl', 'Print the curl command.'], ['help', 'List the commands.'], ['clear', 'Empty the screen.'],
      ].map(([a, b]) => row(b, { kind: 'help', name: a, pad: 2 })));
    }
    if (name === 'curl') return say([row(CURL, { kind: 'code' }), row('', { kind: 'copy' })]);
    if (name === 'example') {
      const k = BY_CLI[(args[0] ? args[0].w : '').toLowerCase()];
      return k ? { ...base, ...example(st, k, cmd) } : error('Choose an example: healthcare, support or product.');
    }
    if (name === 'check') {
      const text = [], rules = [];
      let into = text;
      args.forEach((a) => {
        if (!a.quoted && /^(--|—|–)rule$/i.test(a.w)) { into = []; rules.push(into); } else into.push(a.w);
      });
      const t = text.join(' ').trim(), rs = rules.map((r) => r.join(' ').trim()).filter(Boolean);
      if (!t) return error(TEXT.cliNeedText);
      if (!rs.length) return error(TEXT.cliNeedRule);
      const problem = textProblem(t) || rulesProblem(rs);
      if (problem) return error(problem);
      return { ...base, ...begin(st, t, rs) };
    }
    return error('Unknown command: ' + ws[0].w + '. Type help.');
  }

  // ---------- state ----------
  const vw0 = root.clientWidth || window.innerWidth || 1440;
  let state = {
    view: root.getAttribute('data-view') === 'cli' ? 'cli' : 'normal', theme: chosenTheme(), status: 'done', slow: false, saved: false,
    res: null, last: null, before: null, textMsg: null, ruleMsg: null, hold: 0, text: '', rules: [], left: null, limit: null, resetsAt: null,
    draft: '', copied: false, open: false, clip: 0, gaps: [], plan: [], rows: intro(), input: '', hist: [], at: 0,
    run: 0, play: false, seen: false, leaving: '', vw: vw0,
  };
  state = { ...state, ...exec(state, 'example healthcare'), hist: [], at: 0 };
  let counted = false; // set once a check has answered, so a late status can't overwrite its numbers
  let checkSeq = 0;
  let timers = [];

  function chosenTheme() {
    const t = root.getAttribute('data-theme');
    return t === 'light' || t === 'dark' ? t : systemDark.matches ? 'dark' : 'light';
  }

  const el = {
    views: $('views'), tabN: $('tab-normal'), tabC: $('tab-cli'), tabL: $('tab-light'), tabD: $('tab-dark'),
    text: $('text'), textMsg: $('text-msg'), rule: $('rule'), ruleMsg: $('rule-msg'), ruleList: $('rule-list'), add: $('add'),
    check: $('check'), examples: Array.from(document.querySelectorAll('[data-example]')), band: $('band'), bandBody: $('band-body'),
    counter: $('counter'), term: $('term'), log: $('log'), prompt: $('prompt'), cmd: $('cmd'), quick: Array.from(document.querySelectorAll('[data-run]')),
  };
  const refs = {};
  let atEnd = true;

  function setState(patch, after) {
    const next = typeof patch === 'function' ? patch(state) : patch;
    if (next) {
      const t = el.term;
      atEnd = t ? t.scrollHeight - t.scrollTop - t.clientHeight < 80 : true;
      state = { ...state, ...next };
      render();
    }
    if (after) after();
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

  function render() {
    const st = state, busy = st.status === 'checking', going = st.leaving || st.view;
    const press = (b, on) => b.setAttribute('aria-pressed', String(on));
    press(el.tabN, going === 'normal'); press(el.tabC, going === 'cli');
    press(el.tabL, st.theme === 'light'); press(el.tabD, st.theme === 'dark');
    el.views.classList.toggle('leaving', !!st.leaving);
    renderForm(st, busy);
    renderBand(st);
    renderCli(st, busy);
    document.querySelectorAll('.copy').forEach((b) => { b.textContent = st.copied ? 'Copied' : 'Copy'; });
  }

  let rulesKey = '';
  function renderForm(st, busy) {
    if (el.text.value !== st.text) el.text.value = st.text;
    el.text.readOnly = busy;
    el.text.setAttribute('aria-invalid', String(!!st.textMsg));
    el.textMsg.textContent = st.textMsg || '';
    el.textMsg.hidden = !st.textMsg;
    if (el.rule.value !== st.draft) el.rule.value = st.draft;
    el.rule.readOnly = busy;
    el.rule.setAttribute('aria-invalid', String(!!st.ruleMsg));
    el.ruleMsg.textContent = st.ruleMsg || '';
    el.ruleMsg.hidden = !st.ruleMsg;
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
      // After a Remove, the focus stays in the list instead of falling to the top of the page.
      if (focused !== undefined && !document.activeElement.closest('.rule')) {
        const again = el.ruleList.querySelectorAll('.remove')[Math.min(Number(focused), st.rules.length - 1)];
        (again || el.rule).focus({ preventScroll: true });
      }
    }
    el.check.textContent = busy ? 'Checking' : 'Check';
    el.check.setAttribute('aria-disabled', String(busy));
    el.examples.forEach((b) => {
      const on = st.status === 'done' && st.saved && st.res && st.res.ex === b.dataset.example;
      b.setAttribute('aria-pressed', String(on));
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
  function sentences(t) { return t.match(/[^.]+\./g).map((x) => x.trim()); }
  function message(text, cls) {
    const p = make('p', cls);
    sentences(text).forEach((s) => p.append(make('span', '', s)));
    return p;
  }

  let bandKey = '';
  function renderBand(st) {
    const s = st.res, m = mode(), stack = m === 'stack', wide = m === 'wide';
    const z = size(s.text), read = (st.last || s).text, zr = size(read), folded = st.clip > 0 && !st.open;
    el.band.style.minHeight = st.status === 'done' ? '0px' : st.hold + 'px';
    const key = JSON.stringify([st.status, st.run, m, z.px, zr.px, st.clip, st.open, st.plan, st.saved, read, st.resetsAt]);
    if (key !== bandKey) {
      bandKey = key;
      refs.text = refs.notes = refs.scan = refs.pencil = null;
      const grid = () => {
        const g = make('div', 'band-grid');
        Object.assign(g.style, {
          gridTemplateColumns: wide ? '150px minmax(0, 1fr) 280px' : stack ? 'minmax(0, 1fr)' : 'minmax(0, 1fr) 232px',
          gap: wide ? '24px 44px' : stack ? '12px' : '16px 32px', paddingTop: wide ? '60px' : stack ? '28px' : '44px',
        });
        return g;
      };
      const msgBox = () => { const d = make('div', 'band-msg'); d.style.paddingTop = wide ? '60px' : stack ? '28px' : '44px'; return d; };
      const tone = s.verdict === 'Flag' ? 'var(--red)' : 'var(--blue)';
      let body;
      if (st.status === 'done') {
        body = grid();
        const head = make('div', 'head');
        Object.assign(head.style, { gridColumn: wide ? 'auto' : '1 / -1', display: wide ? 'block' : 'flex' });
        const verdict = make('strong', 'verdict', s.verdict);
        Object.assign(verdict.style, { fontSize: stack ? '44px' : '52px', color: tone });
        head.append(verdict);
        if (st.saved) head.append(make('span', 'saved', 'Saved example'));
        const segs = s.segs.map((x, i) => ({ t: x[0], mark: x[1], i }));
        const mid = make('div', 'mid'), inner = make('div'), checked = make('div');
        inner.style.paddingTop = z.pad + 'px';
        checked.id = 'checked';
        if (stack) checked.setAttribute('aria-hidden', 'true');
        Object.assign(checked.style, { maxHeight: stack ? '0px' : folded ? st.clip + 'px' : 'none', overflow: stack || folded ? 'hidden' : 'visible' });
        checked.append(textPara(z, segs, stack, true));
        inner.append(checked);
        if (stack) {
          // One column: the text is cut after the lines with underlines, and the notes go right below them.
          const end = folded ? st.clip : s.text.length;
          const plan = st.plan.length ? st.plan : [{ from: 0, to: s.text.length, notes: s.notes.map((n, i) => i) }];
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
        if (st.clip > 0) {
          const fold = button('fold', st.open ? 'Show less' : 'Show full text', () => setState({ open: !state.open }));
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
          ul.setAttribute('aria-label', 'Reasons');
          s.notes.forEach((n, i) => ul.append(noteItem(n, i, tone)));
          col.append(ul);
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
          strut.style.fontSize = stack ? '44px' : '52px';
          word.append(strut);
        }
        const mid = make('div', 'mid'), box = make('div', 'scan-box'), scan = make('p', 'scan', read);
        mid.style.paddingTop = zr.pad + 'px';
        box.setAttribute('aria-hidden', 'true');
        Object.assign(box.style, { maxHeight: zr.long ? 12 * zr.lh + 'px' : 'none', overflow: zr.long ? 'hidden' : 'visible' });
        Object.assign(scan.style, { maxWidth: zr.long ? '70ch' : 'none', fontSize: zr.px + 'px', lineHeight: zr.short ? '1.4' : zr.lh + 'px', textWrap: stack ? 'wrap' : 'pretty' });
        const pencil = document.createElementNS(SVG, 'svg'), path = document.createElementNS(SVG, 'path');
        pencil.setAttribute('class', 'pencil');
        pencil.setAttribute('width', zr.px >= 40 ? '34' : '22');
        pencil.setAttribute('viewBox', '0 0 34 8');
        path.setAttribute('d', 'M1.5 5.2C9 2.2 19 6.4 32.5 2.8');
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke-width', '3.4');
        path.setAttribute('stroke-linecap', 'round');
        pencil.append(path);
        box.append(scan, pencil);
        mid.append(box);
        const side = make('div');
        Object.assign(side.style, { minWidth: '0', paddingTop: (stack ? 0 : zr.notePad) + 'px' });
        const slow = make('p', 'slow', TEXT.slow);
        slow.id = 'slow';
        side.append(slow);
        body.append(word, mid, side);
        refs.scan = scan; refs.pencil = pencil;
      } else if (st.status === 'used') {
        body = msgBox();
        const examples = make('div', 'examples used-examples');
        examples.append(make('span', 'examples-label', TEXT.usedNormal));
        Object.keys(SAMPLES).forEach((k) => examples.append(button('used-example', SAMPLES[k].name, () => pick(k))));
        body.append(message(TEXT.used(resetTime(st.resetsAt)), 'msg'), examples);
      } else {
        body = msgBox();
        const again = button('try', 'Try again', () => submit());
        again.dataset.kind = 'line';
        body.append(message(TEXT.down, 'msg msg-down'), again);
      }
      el.bandBody.replaceChildren(body);
    }
    applyBand(st);
  }

  // What changes without rebuilding the result: the motion, the place of each note, the slow line and the counter.
  function applyBand(st) {
    const s = st.res, drawn = st.play && s.verdict === 'Flag' && st.status === 'done', time = timing(s), run = st.seen ? 'running' : 'paused';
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
    el.counter.textContent = counterText(st.left, st.limit);
  }

  // ---------- CLI view ----------
  let rowsShown = null, playShown = null;
  function segSpans(parent, segs, cls) {
    pieces(segs).forEach((p) => {
      const span = make('span', (cls || 'cli-seg') + (p.mark ? ' mark' : '') + (p.nowrap ? ' nowrap' : ''), p.t);
      parent.append(span);
    });
  }
  function renderCli(st, busy) {
    if (st.rows !== rowsShown || (st.play && st.run) !== playShown) {
      rowsShown = st.rows; playShown = st.play && st.run;
      el.log.replaceChildren(...st.rows.map((r) => {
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
        if (r.kind === 'copy') return button('cli-button copy', st.copied ? 'Copied' : 'Copy', copy);
        if (r.kind === 'retry') return button('cli-button', 'Try again', () => run(r.name));
        const div = make('div', 'row');
        Object.assign(div.style, { marginTop: r.gap + 'px', paddingLeft: r.pad + 'ch', color: r.color, fontWeight: r.bold ? '700' : '400' });
        if (st.play && r.run === st.run) div.style.animation = `appear${st.run % 2} 250ms ${EASE} backwards`;
        segSpans(div, r.segs);
        if (r.cursor) { const c = make('span', 'cursor'); c.setAttribute('aria-hidden', 'true'); div.append(c); }
        if (r.aside) div.append(make('span', 'aside', r.aside));
        return div;
      }));
    }
    el.prompt.classList.toggle('busy', busy);
    el.cmd.readOnly = busy;
    const shown = joined(st.input);
    if (el.cmd.value !== shown) el.cmd.value = shown;
    el.quick.forEach((b) => { b.disabled = busy; });
  }

  // ---------- actions ----------
  function stopTimers() { timers.forEach(clearTimeout); timers = []; }

  function startCheck(text, rules) {
    const id = ++checkSeq;
    stopTimers();
    timers.push(setTimeout(() => setState((st) => (st.status === 'checking' && checkSeq === id ? slower(st) : null), () => toEnd(true)), SLOW_AFTER_MS));
    apiCheck(text, rules).then((out) => {
      if (id !== checkSeq) return;
      stopTimers();
      counted = true;
      setState((st) => settle(st, out), () => toEnd(true));
    });
  }

  // The Check button, and Try again.
  function submit() {
    const st = state, text = st.text.trim();
    if (st.status === 'checking') return;
    const textMsg = textProblem(st.text), ruleMsg = rulesProblem(st.rules);
    if (textMsg || ruleMsg) {
      setState({ textMsg, ruleMsg }, () => goTo(textMsg ? el.text : el.rule));
      return;
    }
    const on = document.activeElement;
    if (on && on.dataset && on.dataset.kind === 'line' && !touch()) el.check.focus({ preventScroll: true });
    const hold = el.band.offsetHeight || st.hold;
    setState({ ...begin(st, text, st.rules), hold }, () => reveal());
    startCheck(text, st.rules);
  }

  function run(line) {
    if (state.status === 'checking') return;
    const next = exec(state, line);
    const ran = next.rows && next.rows.length > state.rows.length;
    setState(next, () => { toEnd(); typeAgain(); if (ran) reveal(); });
    if (next.status === 'checking') startCheck(next.last.text, next.last.rules);
  }

  function pick(k) {
    if (state.status === 'checking') return;
    setState((st) => example(st, k, 'example ' + SAMPLES[k].cli), () => reveal());
  }

  function addRule() {
    const d = state.draft.trim();
    if (!d) return;
    setState((st) => { const rules = st.rules.concat(d); return { rules, draft: '', ruleMsg: st.ruleMsg ? rulesProblem(rules) : null }; });
  }
  function removeRule(i) {
    setState((st) => { const rules = st.rules.filter((_, j) => j !== i); return { rules, ruleMsg: st.ruleMsg ? rulesProblem(rules) : null }; });
  }

  let copiedTimer = 0;
  function copy() {
    try {
      navigator.clipboard.writeText(CURL).then(() => {
        clearTimeout(copiedTimer);
        setState({ copied: true });
        copiedTimer = setTimeout(() => setState({ copied: false }), 2000);
      }, () => {});
    } catch (e) { /* no clipboard: the label stays Copy */ }
  }

  // Switching views keeps the text, the rules and the last result. The old view fades out, then the new one in.
  let swapTimer = 0;
  function show(view) {
    if (view === (state.leaving || state.view)) return;
    clearTimeout(swapTimer);
    storage.set('aoc-view', view);
    const swap = () => setState((st) => {
      if (view === 'cli') root.setAttribute('data-view', 'cli'); else root.removeAttribute('data-view');
      const next = { view, leaving: '' }, last = st.last || { text: '', rules: [] };
      const changed = st.text.trim() !== last.text || st.rules.join('\n') !== last.rules.join('\n');
      // If the text or rules changed since the last check, the prompt holds the command for them, not yet run.
      if (view === 'cli' && st.status !== 'checking') next.input = changed && st.text.trim() ? command(st.text.replace(/\s+/g, ' ').trim(), st.rules) : '';
      return next;
    }, () => { if (view === 'cli') typeAgain(); });
    if (still.matches) { swap(); return; }
    setState({ leaving: view });
    swapTimer = setTimeout(swap, 125);
  }

  let fadeTimer = 0;
  function setTheme(theme) {
    if (theme === state.theme) return;
    storage.set('aoc-theme', theme);
    clearTimeout(fadeTimer);
    // Hover transitions are switched off while all colors change together.
    root.setAttribute('data-fade', 'on');
    root.setAttribute('data-theme', theme);
    setState({ theme });
    fadeTimer = setTimeout(() => root.removeAttribute('data-fade'), 300);
  }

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
    const p = refs.scan, m = refs.pencil;
    if (!p || !m || state.status !== 'checking' || still.matches || !p.offsetHeight) {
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
    const p = refs.text, ul = refs.notes, stack = mode() === 'stack';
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
    const now = [refs.text, refs.notes, el.term, refs.scan];
    if (watcher && now.some((n, i) => n !== watched[i])) {
      watcher.disconnect();
      now.forEach((n) => n && watcher.observe(n));
      watched = now;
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
  el.tabN.addEventListener('click', () => show('normal'));
  el.tabC.addEventListener('click', () => show('cli'));
  el.tabL.addEventListener('click', () => setTheme('light'));
  el.tabD.addEventListener('click', () => setTheme('dark'));
  el.text.addEventListener('input', () => setState((st) => ({ text: el.text.value, textMsg: st.textMsg ? textProblem(el.text.value) : null })));
  el.rule.addEventListener('input', () => setState({ draft: el.rule.value }));
  el.rule.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); addRule(); } });
  el.add.addEventListener('click', addRule);
  el.check.addEventListener('click', submit);
  el.examples.forEach((b) => b.addEventListener('click', () => pick(b.dataset.example)));
  document.querySelectorAll('.code-head .copy').forEach((b) => b.addEventListener('click', copy));
  el.quick.forEach((b) => b.addEventListener('click', () => run(b.dataset.run)));
  el.term.addEventListener('click', () => { if (!String(window.getSelection())) el.cmd.focus({ preventScroll: true }); });
  el.cmd.addEventListener('input', onCmdInput);
  el.cmd.addEventListener('keydown', onCmdKey);
  window.addEventListener('scroll', look, { passive: true });
  window.addEventListener('resize', () => { resized(); look(); });
  const onStill = () => pencil(true);
  if (still.addEventListener) still.addEventListener('change', onStill);
  if (systemDark.addEventListener) systemDark.addEventListener('change', () => { if (!root.getAttribute('data-theme')) setState({ theme: chosenTheme() }); });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { measure(); fitInput(); pencil(true); });

  // How many free checks are left, before any check.
  fetch('/web/status', { cache: 'no-store' })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null)
    .then((body) => {
      if (counted) return;
      const c = counts(body);
      setState({ left: c.left, limit: c.left === null ? null : c.limit, resetsAt: c.resetsAt });
    });

  render();
  afterUpdate();
})();
