// Reads what is typed in the CLI view. No DOM in here, so tests/flow.test.ts can run it.
import { charCount, MAX_RULE, MAX_RULES, MAX_TEXT, TEXT } from './flow.js';

const FLAG = (name) => new RegExp(`^(--|—|–)${name}$`, 'i');
const RULE = FLAG('rule'), NO_SAVE = FLAG('no-save'), OPENROUTER = FLAG('openrouter');
const EXAMPLES = { healthcare: 'ad', support: 'reply', product: 'product' };

export const HELP = [
  ['check "text" --rule "rule"', `Check a text. Up to ${MAX_TEXT.toLocaleString('en-US')} characters and ${MAX_RULES} rules. Use --rule once for each rule.`],
  ['--no-save', "Add it to check. Your text isn't saved, only the rules and the result."],
  ['--openrouter', "Add it to check when our server is busy. OpenRouter doesn't train on your text, but it may store it."],
  ['example healthcare', 'Run an example. Also: support, product.'],
  ['curl', 'Print the curl command.'],
  ['help', 'List the commands.'],
  ['clear', 'Empty the screen.'],
];

// Splits a command into words. Quoted parts stay together. Curly quotes work too, and \" puts a quote inside.
// null: a quote isn't closed.
export function words(line) {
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

// The command for a check. short: a long text is cut, for the line in the output.
export function command({ text, rules, noSave, openRouter }, short) {
  const q = (s) => '"' + s.replace(/"/g, '\\"') + '"';
  const t = short && text.length > 400 ? Array.from(text).slice(0, 60).join('').trim() + '…' : text;
  return 'check ' + q(t) + rules.map((r) => ' --rule ' + q(r)).join('') + (noSave ? ' --no-save' : '') + (openRouter ? ' --openrouter' : '');
}

// One line as { name: 'check', text, rules, noSave, openRouter }, { name: 'example', key }, { name: 'clear' | 'help' |
// 'curl' }, or { error, shown }. shown is the shortened command, when the typed one is too long to repeat.
// boxTicked: "Don't save my text" is ticked, which counts here too.
export function parse(line, boxTicked) {
  const ws = words(line);
  if (!ws) return { error: 'Close the quote at the end.' };
  const name = ws[0].w.toLowerCase(), args = ws.slice(1);
  if (name === 'clear' || name === 'help' || name === 'curl') return { name };
  if (name === 'example') {
    const wanted = (args[0] ? args[0].w : '').toLowerCase();
    return Object.hasOwn(EXAMPLES, wanted) ? { name, key: EXAMPLES[wanted] } : { error: 'Choose an example: healthcare, support or product.' };
  }
  if (name !== 'check') return { error: 'Unknown command: ' + ws[0].w + '. Type help.' };
  const said = [], given = [];
  let into = said, noSave = !!boxTicked, openRouter = false;
  args.forEach((a) => {
    if (!a.quoted && NO_SAVE.test(a.w)) noSave = true;
    else if (!a.quoted && OPENROUTER.test(a.w)) openRouter = true;
    else if (!a.quoted && RULE.test(a.w)) { into = []; given.push(into); } else into.push(a.w);
  });
  const text = said.join(' ').trim(), rules = given.map((r) => r.join(' ').trim()).filter(Boolean);
  if (!text) return { error: 'Add a text in quotes after check.' };
  if (!rules.length) return { error: 'Add at least one rule with --rule.' };
  const check = { name, text, rules, noSave, openRouter }, shown = command(check, true), over = charCount(text) - MAX_TEXT;
  if (over > 0) return { error: `The text is ${over.toLocaleString('en-US')} ${over === 1 ? 'character' : 'characters'} too long. The limit is ${MAX_TEXT.toLocaleString('en-US')}.`, shown };
  if (rules.length > MAX_RULES) return { error: `Use up to ${MAX_RULES} rules. You have ${rules.length}.`, shown };
  if (rules.some((r) => charCount(r) > MAX_RULE)) return { error: TEXT.longRule, shown };
  return check;
}
