// Finds the words the model quoted in the original text. The model's copy is never trusted: what is returned
// is always a piece of the original text, or null.
// gate/gate.mjs has a copy of this logic, because the gate is one file: change both together. tests/words.test.ts runs
// the same cases through both.

// Curly and other typographic quotes, compared as the straight ones.
const QUOTES: Record<string, string> = {
  "\u2018": "'",
  "\u2019": "'",
  "\u201A": "'",
  "\u201B": "'",
  "\u201C": '"',
  "\u201D": '"',
  "\u201E": '"',
  "\u201F": '"',
};

// A loose form of a string for comparing, plus where each of its UTF-16 units came from in the original:
// lower case, straight quotes, and every run of whitespace (spaces, tabs, line breaks) as one space.
type Loose = { chars: string; starts: number[]; ends: number[] };

function loosen(original: string): Loose {
  let chars = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let i = 0;
  for (const ch of original) {
    const end = i + ch.length;
    if (/\s/u.test(ch)) {
      if (chars.endsWith(" ")) ends[ends.length - 1] = end;
      else {
        chars += " ";
        starts.push(i);
        ends.push(end);
      }
    } else {
      // Lowercased one character at a time, the same way for the text and the words. A character that becomes
      // more than one unit (like "İ") maps every unit back to the whole original character.
      const loose = QUOTES[ch] ?? ch.toLowerCase();
      for (let u = 0; u < loose.length; u++) {
        starts.push(i);
        ends.push(end);
      }
      chars += loose;
    }
    i = end;
  }
  return { chars, starts, ends };
}

// Wrapper tags in the text are escaped before the model sees them, so the model may quote the escaped form.
function unescapeWrapperTags(words: string): string {
  return words.replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

// The exact piece of `text` that `words` points at, or null if it can't be found.
// First an exact match, then a loose one (see loosen), each also tried with escaped angle brackets undone.
export function findWords(text: string, words: string | null): string | null {
  if (words === null) return null;
  const trimmed = words.trim();
  if (trimmed === "") return null;
  const candidates = [trimmed];
  const unescaped = unescapeWrapperTags(trimmed);
  if (unescaped !== trimmed) candidates.push(unescaped);

  for (const candidate of candidates) {
    if (text.includes(candidate)) return candidate;
  }
  const looseText = loosen(text);
  for (const candidate of candidates) {
    const needle = loosen(candidate).chars.trim();
    if (needle === "") continue;
    const at = looseText.chars.indexOf(needle);
    if (at !== -1) return text.slice(looseText.starts[at], looseText.ends[at + needle.length - 1]);
  }
  return null;
}
