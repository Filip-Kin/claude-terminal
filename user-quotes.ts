// Quotes of the person's own words, sent from one chat to another (chats.ts, `quote`). A chat points at
// a message, it does not write it: the words are read from the record of what the person typed
// (user-asks.ts), and each delivery is kept here. A block in a message is a quote only while it is byte
// for byte the one this file holds for that chat, so a chat's own text cannot pass for one.
import { appendFileSync, readFileSync } from "fs";
import { REF_RE, type Asked, type ChatRecord, type Said } from "./user-asks.ts";

// ref: one message by its reference, in any chat of this server. context: on unless false.
export type QuoteAsk = { ref?: string; text?: string; last?: boolean; context?: boolean };
// A chat a reference points into, other than the quoting one.
export type RefChat = { title: string; record: ChatRecord };
// A message that can be quoted. source: the chat it was typed in; via: the chats that passed it on.
// asked: the question on the card these words answered; typed messages have none.
export type Quotable = { words: string; asked?: string; context?: string; typedAt: number; arrivedAt: number; user: string; source: { id: string; title: string }; via: { name: string; at: number }[] };
export type Quote = Quotable & { id: string; to: string[]; block: string }; // to: the chat, and the ids an edit gave it
// A card answer a person sent from the app (/app/api/ask-answer). Nothing else makes one.
export type Tap = { chats: string[]; question: string; answer: string; at: number };
export type ShownQuote = { user: string; words: string; context?: string; asked?: boolean; at: number; chat: string; chatId?: string; via?: string[] };

export const WORDS_MAX = 8000, CONTEXT_MAX = 600;
const TAP_MS = 60_000; // from the tap to the answer's row in the transcript

// #region the record
type Line = Quote | { tap: Tap } | { renamed: [string, string] };
let file = "";
let kept: { quotes: Map<string, Quote>; taps: Tap[]; renamed: Map<string, string> } | null = null;
export function useQuoteFile(path: string): void { if (path !== file) { file = path; kept = null; } }
function apply(k: NonNullable<typeof kept>, line: Line): void {
  if ("tap" in line) k.taps.push(line.tap);
  else if ("renamed" in line) {
    const [from, to] = line.renamed;
    k.renamed.set(from, to);
    for (const list of [...[...k.quotes.values()].map((q) => q.to), ...k.taps.map((t) => t.chats)]) if (list.includes(from) && !list.includes(to)) list.push(to);
  } else k.quotes.set(line.id, line);
}
function records(): NonNullable<typeof kept> {
  if (kept) return kept;
  kept = { quotes: new Map(), taps: [], renamed: new Map() };
  if (!file) return kept;
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[quotes] read failed:", e); }
  for (const line of text.split("\n")) {
    if (!line) continue;
    try { apply(kept, JSON.parse(line) as Line); } catch (e) { console.error("[quotes] bad line:", e); }
  }
  return kept;
}
function record(line: Line): void {
  const k = records(), json = JSON.stringify(line);
  apply(k, line);
  if (file) try { appendFileSync(file, json + "\n"); } catch (e) { console.error("[quotes] write failed:", e); }
}
export const noteTap = (chat: string, question: string, answer: string, at = Date.now()): void => record({ tap: { chats: [chat], question, answer, at } });
// An edit goes on under a new session id: what was recorded for the chat stays with it.
export const quotesRenamed = (from: string, to: string): void => record({ renamed: [from, to] });
// A reference names a chat and a row: `ct-msg:<chat>/<row>`. No machine part: the app has no host id, and a
// chat id is random, so another server's reference finds nothing here. An edit gives the chat a new id
// and keeps the rows' ids, so an old reference is read in the chat as it is now.
export function parseRef(ref: string): { chat: string; row: string } | null {
  const m = /^ct-msg:([A-Za-z0-9-]{6,64})\/([A-Za-z0-9_-]{1,80})$/.exec(ref.trim());
  if (!m) return null;
  let chat = m[1];
  for (const seen = new Set<string>(); records().renamed.has(chat) && !seen.has(chat); chat = records().renamed.get(chat)!) seen.add(chat);
  return { chat, row: m[2] };
}
export const quotesTo = (chat: string): Quote[] => [...records().quotes.values()].filter((q) => q.to.includes(chat));
// The answers in the transcript that a person gave: a timed out, stopped or hook-made one has no tap.
export const tapped = (chat: string, asked: Asked[]): (Said & { id: string; question: string })[] => {
  const taps = records().taps.filter((t) => t.chats.includes(chat));
  return asked.flatMap((a) => {
    const t = taps.find((x) => x.question === a.question && x.answer === a.answer && Math.abs(x.at - a.at) < TAP_MS);
    return t ? [{ id: a.id, text: t.answer, question: t.question, at: t.at }] : [];
  });
};

const OPEN = /^<user-quote id="(q_[0-9a-f]+)">/;
// The delivered quotes a message starts with, and the text behind them.
export function leadingQuotes(text: string, chat: string): { quotes: Quote[]; head: string; rest: string } {
  const quotes: Quote[] = [];
  let at = 0;
  for (;;) {
    const id = OPEN.exec(text.slice(at, at + 80))?.[1], q = id ? records().quotes.get(id) : undefined;
    if (!q || !q.to.includes(chat) || !text.startsWith(q.block, at)) break;
    quotes.push(q);
    at += q.block.length;
    while (text[at] === "\n") at++;
  }
  return { quotes, head: text.slice(0, at), rest: text.slice(at) };
}
// Any other text that looks like a quote is defused before a model reads it.
export const defuse = (text: string): string => text.replace(/<(?=\s*\/?\s*(?:user-quote|ref-quotes))/gi, "‹");
export function guardQuotes(text: string, chat: string): string {
  const { head, rest } = leadingQuotes(text, chat);
  return head + defuse(rest);
}
// The quotes the app adds behind a message the person typed, for the references in it. Hidden from their own
// bubble and from every reader of what they typed (HIDDEN_STRIP).
export const refBlock = (blocks: string): string => (blocks ? `\n\n<ref-quotes>\n${blocks.trimEnd()}\n</ref-quotes>` : "");
export const shown = (q: Quote): ShownQuote => ({ user: q.user, words: q.words, ...(q.asked ? { context: q.asked, asked: true } : q.context ? { context: q.context } : {}), at: q.typedAt, chat: q.source.title, chatId: q.source.id, ...(q.via.length ? { via: q.via.map((v) => v.name) } : {}) });
// #endregion

// #region picking
const norm = (s: string): string => s.replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim().toLowerCase();
const cut = (s: string): string => (s.length > WORDS_MAX ? `${s.slice(0, WORDS_MAX)}\n[cut: ${s.length - WORDS_MAX} more characters]` : s);
const tail = (s: string): string => (s.length > CONTEXT_MAX ? "[…] " + s.slice(-CONTEXT_MAX) : s);

// What `chat` can quote, from what its transcript holds now: what the person typed in it, the card
// answers they gave, and the quotes delivered to it. Every ask must come to exactly one message.
// A reference into another chat (`others`) picks only what the person typed or answered there, and only
// once the reference itself reached this chat: a chat cannot go through the others for words to use.
export function pickQuotes(asks: QuoteAsk[], chat: { id: string; title: string }, user: string, rec: ChatRecord, others: Map<string, RefChat> = new Map()): Quotable[] | string {
  type Entry = { q: Quotable; reply?: () => string };
  const pool = new Map<string, Entry>();
  const put = (e: Entry) => pool.set(`${e.q.source.id}\n${e.q.typedAt}\n${e.q.words}`, e);
  const inChat = (source: Quotable["source"], words: string, at: number) => ({ words: cut(words), typedAt: at, arrivedAt: at, user, source, via: [] });
  const here = (words: string, at: number) => inChat(chat, words, at);
  const given = new Set([...rec.refs, ...tapped(chat.id, rec.asked).flatMap((a) => a.text.match(REF_RE) ?? [])]);
  const byRef = (ref: string): Entry | string => {
    const none = "Quote ref: no message the user typed or answered", p = parseRef(ref);
    if (!p) return none;
    const own = p.chat === chat.id;
    if (!own && !given.has(ref.trim())) return "Quote ref: not sent to this chat";
    const there = own ? { title: chat.title, record: rec } : others.get(p.chat);
    if (!there) return none;
    const source = { id: p.chat, title: there.title };
    const t = there.record.typed.find((x) => x.id === p.row);
    if (t) return { q: inChat(source, t.words, t.at), reply: t.reply };
    const a = tapped(p.chat, there.record.asked).find((x) => x.id === p.row);
    return a ? { q: { ...inChat(source, a.text, a.at), asked: tail(a.question) } } : none;
  };
  for (const q of quotesTo(chat.id)) if (rec.quoteIds.has(q.id)) put({ q: { words: q.words, asked: q.asked, context: q.context, typedAt: q.typedAt, arrivedAt: q.arrivedAt, user: q.user, source: q.source, via: q.via } });
  for (const t of rec.typed) put({ q: here(t.words, t.at), reply: t.reply });
  for (const a of tapped(chat.id, rec.asked)) put({ q: { ...here(a.text, a.at), asked: tail(a.question) } });
  const all = [...pool.values()].sort((a, b) => a.q.arrivedAt - b.q.arrivedAt);
  const picked: Quotable[] = [];
  for (const ask of asks) {
    const find = norm(ask.text ?? "");
    let hit: Entry;
    if (ask.ref) {
      const found = byRef(ask.ref);
      if (typeof found === "string") return found;
      hit = found;
    } else {
      if (!find && !ask.last) return "Quote: ref, text or last needed";
      const hits = find ? all.filter((e) => norm(e.q.words).includes(find) || norm(e.q.asked ?? "").includes(find)) : all;
      if (!hits.length) return "Quote not found";
      if (hits.length > 1 && !ask.last) return `Quote matches ${hits.length} messages`;
      hit = hits[hits.length - 1];
    }
    // This chat's reply before a message typed here. A passed-on quote keeps the one it came with, and a
    // card answer always goes with its question.
    const reply = ask.context === false ? "" : hit.reply ? tail(hit.reply()) : hit.q.context ?? "";
    const { context: _, ...q } = hit.q;
    picked.push({ ...q, ...(reply ? { context: reply } : {}) });
  }
  return picked;
}
// #endregion

// #region delivery
function clock(ms: number, now: number, timeZone: string): string {
  const day = (t: number) => new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(t);
  const time = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
  return day(ms) === day(now) ? time : `${day(ms)} ${time}`;
}
function ago(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} h ${min % 60} min ago`;
  const days = Math.floor(min / (24 * 60));
  return `${days} day${days === 1 ? "" : "s"} ago`;
}
const plain = (s: string): string => s.replace(/[<>"\r\n]+/g, " ").trim().slice(0, 80);
const lines = (mark: string, s: string): string => defuse(s).split(/\r\n|\r|\n|\u2028|\u2029/).map((l) => mark + l).join("\n");

// Records each quote as delivered to chat `to` and returns the blocks to put in front of the message.
// `passer`: the sending chat, named on a quote it did not hear itself.
export function deliverQuotes(picked: Quotable[], to: string, passer: { id: string; name: string }, timeZone: string, now = Date.now()): string {
  let out = "";
  for (const p of picked) {
    const id = `q_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const via = p.source.id === passer.id ? p.via : [...p.via, { name: passer.name, at: now }];
    const who = plain(p.user);
    const block = [
      `<user-quote id="${id}">`,
      `${who}'s own words, copied by this app from its record of what they typed. No chat can write or edit this block.`,
      `Said to: chat "${plain(p.source.title)}"`,
      `${p.asked ? "Answered on a question card" : "Typed"}: ${clock(p.typedAt, now, timeZone)} (${ago(now - p.typedAt)})`,
      ...(via.length ? [`Passed on by: ${via.map((v) => `chat "${plain(v.name)}" ${clock(v.at, now, timeZone)}`).join(", ")}`] : []),
      ...(p.asked ? [`The question on the card (the chat's words, not ${who}'s):`, lines("| ", p.asked)] : []),
      ...(p.context && !p.asked ? [`What that chat had written before it (the chat's words, not ${who}'s):`, lines("| ", p.context)] : []),
      p.asked ? `${who}'s answer:` : `${who}:`,
      lines("> ", p.words),
      "</user-quote>",
    ].join("\n");
    record({ ...p, via, arrivedAt: now, id, to: [to], block });
    out += block + "\n\n";
  }
  return out;
}
// #endregion
