// What the sidebar search matches inside a message, shared by the server (snippet) and the page (jump to the hit).

// Lower case without accents, one character for one, so a position in the result is the same position in the input.
export const fold = (s: string): string =>
  s.replace(/[^\x00-\x7f]/g, (c) => (c.normalize("NFD")[0] ?? c).toLowerCase()[0] ?? c).toLowerCase();

// The words of a query. A word matches from its start ("mon" finds "money"), all words must be there.
export const searchTerms = (q: string): string[] => fold(q.normalize("NFC")).match(/[\p{L}\p{N}\p{Co}]+/gu) ?? [];

const wordStart = (text: string, word: string): number => {
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) if (i === 0 || !/[\p{L}\p{N}]/u.test(text[i - 1]!)) return i;
  return -1;
};

// Where to show `text` for `q`: the phrase as typed, else the first of the words. null: not every word starts in it.
// `anywhere` also takes a word found mid-word: rendered text runs two paragraphs together.
export function findMatch(text: string, q: string, anywhere = false): { at: number; length: number } | null {
  const terms = searchTerms(q);
  if (!terms.length) return null;
  const t = fold(text), phrase = fold(q.trim());
  const find = anywhere ? (w: string) => t.indexOf(w) : (w: string) => wordStart(t, w);
  const whole = find(phrase);
  if (whole >= 0) return { at: whole, length: phrase.length };
  let best: { at: number; length: number } | null = null;
  for (const w of terms) {
    const at = find(w);
    if (at < 0) return null;
    if (!best || at < best.at) best = { at, length: w.length };
  }
  return best;
}

// The first block that shows the hit: the phrase, then all words at word starts, then all words anywhere.
export function findHitIndex(texts: string[], q: string): number {
  const phrase = fold(q.trim());
  for (const test of [
    (t: string) => phrase.length > 0 && wordStart(fold(t), phrase) >= 0,
    (t: string) => findMatch(t, q) !== null,
    (t: string) => (searchTerms(q).length ? findMatch(t, q, true) !== null : phrase.length > 0 && fold(t).includes(phrase)),
  ]) {
    const i = texts.findIndex(test);
    if (i >= 0) return i;
  }
  return -1;
}

// The Conversations group: the loaded chats that match, plus the server's matches among all chats, newest first.
// A loaded row wins over the server's row for the same chat. No server rows: the loaded matches as they are.
export function mergeTitleMatches<T extends { sessionId: string; title: string; mtime: number }>(loaded: T[], server: T[], q: string): T[] {
  const needle = q.toLowerCase();
  const has = (c: T) => (c.title || "").toLowerCase().includes(needle);
  const out = loaded.filter(has);
  const ids = new Set(loaded.map((c) => c.sessionId));
  const more = server.filter((c) => !ids.has(c.sessionId) && has(c)); // the server rows of an older query drop out at once
  return more.length ? [...out, ...more].sort((a, b) => b.mtime - a.mtime) : out;
}
