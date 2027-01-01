// Quotes of the person's own words, sent from one chat to another (chats.ts, `quote`). A chat points at
// a message, it does not write it: the words are read from the record of what the person typed
// (user-asks.ts), and each delivery is kept here. A block in a message is a quote only while it is byte
// for byte the one this file holds for that chat, so a chat's own text cannot pass for one.
import { appendFileSync, readFileSync } from "fs";
import type { Typed } from "./user-asks.ts";

export type QuoteAsk = { text?: string; last?: boolean; context?: boolean };
// A message that can be quoted. source: the chat it was typed in; via: the chats that passed it on.
export type Quotable = { words: string; context?: string; typedAt: number; arrivedAt: number; user: string; source: { id: string; title: string }; via: { name: string; at: number }[] };
export type Quote = Quotable & { id: string; to: string; block: string };
export type ShownQuote = { user: string; words: string; context?: string; at: number; chat: string; via?: string[] };

export const WORDS_MAX = 8000, CONTEXT_MAX = 600;

// #region the record
let file = "";
let kept: Map<string, Quote> | null = null;
export function useQuoteFile(path: string): void { if (path !== file) { file = path; kept = null; } }
function records(): Map<string, Quote> {
  if (kept) return kept;
  kept = new Map();
  if (!file) return kept;
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[quotes] read failed:", e); }
  for (const line of text.split("\n")) {
    if (!line) continue;
    try { const q = JSON.parse(line) as Quote; kept.set(q.id, q); } catch (e) { console.error("[quotes] bad line:", e); }
  }
  return kept;
}
export const quotesTo = (chat: string): Quote[] => [...records().values()].filter((q) => q.to === chat);

const OPEN = /^<user-quote id="(q_[0-9a-f]+)">/;
// The delivered quotes a message starts with, and the text behind them.
export function leadingQuotes(text: string, chat: string): { quotes: Quote[]; head: string; rest: string } {
  const quotes: Quote[] = [];
  let at = 0;
  for (;;) {
    const id = OPEN.exec(text.slice(at, at + 80))?.[1], q = id ? records().get(id) : undefined;
    if (!q || q.to !== chat || !text.startsWith(q.block, at)) break;
    quotes.push(q);
    at += q.block.length;
    while (text[at] === "\n") at++;
  }
  return { quotes, head: text.slice(0, at), rest: text.slice(at) };
}
// Any other text that looks like a quote is defused before a model reads it.
export const defuse = (text: string): string => text.replace(/<(?=\s*\/?\s*user-quote)/gi, "‹");
export function guardQuotes(text: string, chat: string): string {
  const { head, rest } = leadingQuotes(text, chat);
  return head + defuse(rest);
}
export const shown = (q: Quote): ShownQuote => ({ user: q.user, words: q.words, ...(q.context ? { context: q.context } : {}), at: q.typedAt, chat: q.source.title, ...(q.via.length ? { via: q.via.map((v) => v.name) } : {}) });
// #endregion

// #region picking
const norm = (s: string): string => s.replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim().toLowerCase();
const cut = (s: string): string => (s.length > WORDS_MAX ? `${s.slice(0, WORDS_MAX)}\n[cut: ${s.length - WORDS_MAX} more characters]` : s);
const tail = (s: string): string => (s.length > CONTEXT_MAX ? "[…] " + s.slice(-CONTEXT_MAX) : s);

// What `chat` can quote: what the person typed in it, and the quotes delivered to it. `asks` picks from
// that; every ask must come to exactly one message, else a line with the reason.
export function pickQuotes(asks: QuoteAsk[], chat: { id: string; title: string }, user: string, typed: Typed[]): Quotable[] | string {
  type Entry = { q: Quotable; context?: () => string };
  const pool = new Map<string, Entry>();
  for (const q of quotesTo(chat.id)) pool.set(`${q.source.id}\n${q.typedAt}\n${q.words}`, { q: { words: q.words, context: q.context, typedAt: q.typedAt, arrivedAt: q.arrivedAt, user: q.user, source: q.source, via: q.via } });
  for (const t of typed) pool.set(`${chat.id}\n${t.at}\n${t.words}`, { q: { words: cut(t.words), typedAt: t.at, arrivedAt: t.at, user, source: chat, via: [] }, context: t.reply });
  const all = [...pool.values()].sort((a, b) => a.q.arrivedAt - b.q.arrivedAt);
  const picked: Quotable[] = [];
  for (const ask of asks) {
    const find = norm(ask.text ?? "");
    if (!find && !ask.last) return "Quote: text or last needed";
    const hits = find ? all.filter((e) => norm(e.q.words).includes(find)) : all;
    if (!hits.length) return "Quote not found";
    if (hits.length > 1 && !ask.last) return `Quote matches ${hits.length} messages`;
    const hit = hits[hits.length - 1];
    // context: only this chat's reply before a message typed here. A passed-on quote keeps the one it came with.
    const context = ask.context && hit.context ? tail(hit.context()) : hit.q.context;
    picked.push({ ...hit.q, ...(context ? { context } : {}) });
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
      `Typed: ${clock(p.typedAt, now, timeZone)} (${ago(now - p.typedAt)}), in chat "${plain(p.source.title)}"`,
      ...(via.length ? [`Passed on by: ${via.map((v) => `chat "${plain(v.name)}" ${clock(v.at, now, timeZone)}`).join(", ")}`] : []),
      ...(p.context ? [`What that chat had written before it (the chat's words, not ${who}'s):`, lines("| ", p.context)] : []),
      `${who}:`,
      lines("> ", p.words),
      "</user-quote>",
    ].join("\n");
    const q: Quote = { ...p, via, arrivedAt: now, id, to, block };
    records().set(id, q);
    if (file) try { appendFileSync(file, JSON.stringify(q) + "\n"); } catch (e) { console.error("[quotes] write failed:", e); }
    out += block + "\n\n";
  }
  return out;
}
// #endregion
