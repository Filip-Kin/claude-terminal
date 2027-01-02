// What the person last said about a chat's plan, model or effort: the check in front of switch_chat
// (chats.ts). Only words a person typed count: rows the browser stamped as human (user-rows.ts) and the
// answers given on an ask_user card. Another chat's message, a trigger, a spawn brief and the model's own
// text are never read. The newest message that says something on the subject decides, so "stay on Shared"
// ends an earlier "switch as you like". A pattern check, not a reader: what it cannot place is no
// permission, and the chat asks with ask_user.
import { transcriptLines } from "./transcript-lines.ts";
import { HIDDEN_STRIP, textOfContent } from "./user-rows.ts";

export type Subject = "plan" | "model" | "effort";
export type Said = { text: string; at: number; question?: string; before?: () => string }; // question: the card this answers; before: what the chat had written just before it
// words: the whole message, for a quote of it (user-quotes.ts); reply: what the chat had written before it.
export type Typed = { id: string; words: string; at: number; reply: () => string }; // id: the row's, part of its reference
export type Asked = { id: string; question: string; answer: string; at: number }; // an ask_user card and what came back
// What a chat's transcript holds now, for quotes. A deleted or edited-away turn is in none of these.
// refs: the ct-msg references that reached the chat, typed into it or sent to it.
export type ChatRecord = { typed: Typed[]; asked: Asked[]; quoteIds: Set<string>; refs: Set<string> };
export type Choice = { id: string; words: string[] }; // the words that name it in a sentence

// #region reading
const PASTED = /<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\b[^>]*>/g;
export const typedText = (raw: string): string => raw.replace(HIDDEN_STRIP, "").replace(PASTED, "").trim();
type Row = { type?: string; uuid?: string; timestamp?: string; isMeta?: boolean; isSidechain?: boolean; isCompactSummary?: boolean; origin?: { kind?: string }; message?: { model?: string; content?: unknown }; attachment?: { type?: string; prompt?: unknown; source_uuid?: string; origin?: { kind?: string } } };
const parse = (line: string): Row | null => { try { return JSON.parse(line) as Row; } catch { return null; /* half-written last line */ } };
const queuedOf = (o: Row) => (o.type === "attachment" && o.attachment?.type === "queued_command" ? o.attachment : null); // sent while a turn ran
// The rows a person typed: stamped `human`, as a turn or as a message inside one.
async function humanRows(path: string): Promise<{ lines: string[]; rows: { content: unknown; at: number; id: string; index: number }[] }> {
  const { lines } = await transcriptLines(path);
  const rows: { content: unknown; at: number; id: string; index: number }[] = [];
  lines.forEach((line, index) => {
    if (!line.includes('"human"')) return;
    const o = parse(line);
    if (!o || o.isMeta || o.isSidechain || o.isCompactSummary) return;
    const queued = queuedOf(o);
    if ((queued ? queued.origin ?? o.origin : o.type === "user" ? o.origin : null)?.kind !== "human") return;
    rows.push({ content: queued ? queued.prompt : o.message?.content, at: Date.parse(o.timestamp ?? "") || 0, id: queued?.source_uuid ?? o.uuid ?? String(index), index });
  });
  return { lines, rows };
}
export async function saidIn(path: string): Promise<Said[]> {
  const { lines, rows } = await humanRows(path);
  return rows.flatMap((r) => { const text = typedText(textOfContent(r.content)); return text ? [{ text, at: r.at, before: () => replyBefore(lines, r.index) }] : []; });
}

type Block = { type?: string; text?: string };
type ToolBlock = { type?: string; id?: string; name?: string; input?: { question?: unknown }; tool_use_id?: string; content?: unknown; is_error?: boolean };
const blocksOf = (content: unknown): Block[] => (Array.isArray(content) ? (content as Block[]) : typeof content === "string" ? [{ type: "text", text: content }] : []);
// The message as typed, whole: pasted text and attached files are named, not carried.
function wordsOf(content: unknown): string {
  const text = textOfContent(content).replace(HIDDEN_STRIP, "").replace(PASTED, "[pasted text]").trim();
  const files = blocksOf(content).flatMap((b) => (b.type === "image" ? ["[image]"] : b.type === "document" ? ["[file]"] : []));
  return [text, ...files].filter(Boolean).join(" ");
}
// The text of the turn before row `index`.
function replyBefore(lines: string[], index: number): string {
  const out: string[] = [];
  for (let i = index - 1; i >= 0; i--) {
    const o = parse(lines[i]);
    if (!o || o.isSidechain) continue;
    if (o.type === "assistant" && o.message?.model !== "<synthetic>") {
      out.unshift(...blocksOf(o.message?.content).flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])));
    } else if (o.type === "user" || queuedOf(o)) {
      if (blocksOf(o.message?.content).some((b) => b.type === "tool_result")) continue;
      if (out.length || (o.origin ?? o.attachment?.origin)?.kind === "human") break;
    }
  }
  return out.join("\n").replace(/<title>[\s\S]*?<\/title>/gi, "").trim();
}
// Every message the person typed here that can be quoted. A message that is only pasted text is not one.
export async function typedIn(path: string): Promise<Typed[]> {
  const { lines, rows } = await humanRows(path);
  const out = new Map<string, Typed>(); // a row copied by a compaction or a resume counts once
  for (const r of rows) {
    const words = wordsOf(r.content);
    if (words.replace(/\[pasted text\]/g, "").trim() && !words.startsWith("<")) out.set(r.id, { id: r.id, words, at: r.at, reply: () => replyBefore(lines, r.index) });
  }
  return [...out.values()];
}
async function askedIn(path: string): Promise<Asked[]> {
  const open = new Map<string, string>(), out = new Map<string, Asked>(); // tool_use id -> its question
  for (const line of (await transcriptLines(path)).lines) {
    const asks = line.includes("__ask_user");
    if (!asks && !(open.size && line.includes('"tool_result"'))) continue;
    const o = parse(line);
    if (!o || o.isSidechain) continue;
    for (const b of Array.isArray(o.message?.content) ? (o.message.content as ToolBlock[]) : []) {
      if (o.type === "assistant" && b.type === "tool_use" && b.name === "mcp__app-ui__ask_user" && b.id) open.set(b.id, String(b.input?.question ?? ""));
      const question = b.type === "tool_result" && !b.is_error ? open.get(b.tool_use_id ?? "") : undefined;
      if (question !== undefined) out.set(b.tool_use_id!, { id: b.tool_use_id!, question, answer: textOfContent(b.content), at: Date.parse(o.timestamp ?? "") || 0 });
    }
  }
  return [...out.values()];
}
const QUOTE_ID = /<user-quote id="(q_[0-9a-f]+)">/g;
export const REF_RE = /ct-msg:[A-Za-z0-9-]{6,64}\/[A-Za-z0-9_-]{1,80}/g;
// What was put in front of the chat: the quotes delivered to it and still in it, and the references in its
// messages. A tool result and the chat's own text are neither.
async function sentTo(path: string): Promise<{ quoteIds: Set<string>; refs: Set<string> }> {
  const quoteIds = new Set<string>(), refs = new Set<string>();
  for (const line of (await transcriptLines(path)).lines) {
    if (!line.includes("<user-quote id=") && !line.includes("ct-msg:")) continue;
    const o = parse(line);
    const queued = o && queuedOf(o);
    if (!o || o.isSidechain || (o.type !== "user" && !queued)) continue;
    const content = queued ? queued.prompt : o.message?.content;
    if (blocksOf(content).some((b) => b.type === "tool_result")) continue;
    const text = textOfContent(content);
    // in front of another chat's message, or added behind a typed one for its references
    const added = text.startsWith("<user-quote ") ? text : (queued ? queued.origin ?? o.origin : o.origin)?.kind === "human" ? /<ref-quotes>[\s\S]*?<\/ref-quotes>/.exec(text)?.[0] ?? "" : "";
    for (const m of added.matchAll(QUOTE_ID)) quoteIds.add(m[1]);
    for (const m of text.matchAll(REF_RE)) refs.add(m[0]);
  }
  return { quoteIds, refs };
}
export const emptyRecord = (): ChatRecord => ({ typed: [], asked: [], quoteIds: new Set(), refs: new Set() });
export const chatRecord = async (path: string): Promise<ChatRecord> => ({ typed: await typedIn(path), asked: await askedIn(path), ...(await sentTo(path)) });
// #endregion

// #region judging
const ASKS = /\b(?:switch\w*|mov(?:e|ing)|chang(?:e|ing)|us(?:e|ing)|run(?:ning)?|go(?:ing)?|put(?:ting)?|set(?:ting)?|pick|select|leverag\w*|continue|start|try|spawn\w*|allow\w*|prefer|balance|spread|rais\w+|lower\w*|increas\w+|reduc\w+|drop|bump|stay|keep|remain|back)\b/i;
const REFUSES = /\b(?:don['’]?t|do not|never|stop|avoid|no longer|not)\s+(?:\w+\s+){0,2}?(?:switch|chang|mov|us|run|touch|leav|go|put|tak|rais|lower)\w*/i;
const QUESTION = /^(?:which|what(?! if\b)|why|how|is|are|am|did|do|does|when|where|who|was|were|has|have)\b.*\?$/i;
const NO = /^\W*(?:no|nope|not|don['’]?t|do not|never|cancel|later|leave)\b/i;
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const oneOf = (words: string[]): string => (words.length ? words.map(esc).join("|") : "(?!)");
const names = (text: string, c: Choice): boolean => c.words.some((w) => new RegExp(`(?<![\\w-])${esc(w)}(?![\\w-])`, "i").test(text));

// Whether a sentence is about this chat's plan, model or effort. "plan", "model" and "effort" are also
// everyday words ("go with that plan"), and a plan can be called Work: each needs its context.
function subjectOf(kind: Subject, choices: Choice[]): (s: string) => boolean {
  const n = oneOf(choices.flatMap((c) => c.words)), plan = "(?:plan|account|subscription)s?";
  const res = kind === "plan" ? [
    `(?<!\\ban?\\s+)\\b(?:${n})\\s+(?:(?:claude|max|team)\\s+)?${plan}\\b`,
    `\\b${plan}\\s+["“']?(?:${n})\\b`,
    `\\b(?:between|claude|usage)\\s+(?:(?:the|my|your|our|claude|different)\\s+){0,2}${plan}\\b`,
    `\\b(?:my|your)\\s+other\\s+(?:claude\\s+)?${plan}\\b`,
    `\\bswitch\\w*\\s+(?:\\w+\\s+){0,3}${plan}\\b`,
    `\\b(?:switch\\w*|mov(?:e|ing)|chang(?:e|ing)|stay|keep|remain)\\s+(?:\\w+\\s+){0,2}(?:to|on|onto)\\s+(?:(?:the|my|your)\\s+)?["“']?(?:${n})\\b(?!\\s+(?:on|with|for|in|at|through|out)\\b)`,
    `\\bback\\s+to\\s+(?!work\\b)(?:(?:the|my|your)\\s+)?["“']?(?:${n})\\b`,
    // "run that one on shared": the name ends the thought ("on shared storage" and "on work" are everyday words)
    `\\b(?:run(?:ning)?|put(?:ting)?|us(?:e|ing))\\s+(?:[\\w-]+\\s+){0,5}?on\\s+(?!work\\b)["“']?(?:${n})\\b(?=["”']?\\s*(?:[.,;!?)]|$|(?:then|now|instead|please|for now)\\b))`,
  ] : kind === "model" ? [
    `(?<![\\w-])(?:${n})(?![\\w-])`,
    `\\bbetween\\s+(?:(?:the|different|claude)\\s+){0,2}models\\b`,
    `\\bswitch\\w*\\s+(?:\\w+\\s+){0,3}models?\\b`,
    `\\b(?:us(?:e|ing)|pick|select|try|chang(?:e|ing))\\s+(?:\\w+\\s+){0,2}(?:other|another|any|different|claude|your|whichever|cheaper|better|smarter|smaller|bigger|stronger|faster)\\s+(?:claude\\s+)?models?\\b`,
  ] : [
    `\\b(?:${n})\\s+(?:(?:reasoning|thinking)\\s+)?efforts?\\b`,
    `\\befforts?\\s+(?:levels?\\s+)?(?:(?:to|at|on|of|is)\\s+)?["“']?(?:${n})\\b`,
    `\\b(?:between|switch\\w*|chang\\w+|rais\\w+|lower\\w*|set\\w*|increas\\w+|reduc\\w+|drop|your)\\s+(?:\\w+\\s+){0,3}efforts?\\b`,
  ];
  const all = res.map((r) => new RegExp(r, "i"));
  return (s) => all.some((r) => r.test(s));
}

type Verdict = boolean | null; // null: says nothing on it
// What a card returns when nobody answered it. Never a person's words, wherever it was stored.
const NO_ANSWER = /^\((?:the user did not answer|conversation closed|ask_user needs)\b/;
function judge(said: Said, target: string, choices: Choice[], about: (s: string) => boolean): Verdict {
  if (NO_ANSWER.test(said.text)) return null;
  let named: string[] = [], refused: string[] = [], any = false, none = false;
  const idsIn = (s: string) => choices.filter((c) => names(s, c)).map((c) => c.id);
  for (const raw of said.text.split(/(?<=[.!?])\s+|\n+/)) {
    const s = raw.trim().replace(/\bwhy don['’]?t (you|we)\b/gi, "$1 can");
    if (!about(s) || QUESTION.test(s)) continue;
    const kept: string[] = [];
    for (const part of s.split(/[,;]\s*/)) {
      if (!REFUSES.test(part)) { kept.push(part); continue; }
      const ids = idsIn(part);
      if (ids.length) refused.push(...ids); else none = true;
    }
    const rest = kept.join(", ");
    if (!about(rest) || !ASKS.test(rest)) continue;
    const ids = idsIn(rest);
    if (ids.length) named.push(...ids); else any = true;
  }
  if (refused.includes(target) || (none && !named.includes(target))) return false;
  if (named.includes(target) || any) return true;
  if (named.length) return false;
  if (said.question === undefined || !about(said.question)) return null;
  // the answer on a card whose question is about it: "Yes", or the option's label
  if (NO.test(said.text)) return false;
  const picked = idsIn(said.text), asked = picked.length ? picked : idsIn(said.question);
  return !asked.length || asked.includes(target);
}

// The person's latest words on the subject when they ask for, or allow, this target; else null.
export function permission(said: Said[], kind: Subject, target: string, choices: Choice[]): Said | null {
  const about = subjectOf(kind, choices);
  for (const s of [...said].sort((a, b) => b.at - a.at)) {
    const v = judge(s, target, choices, about);
    if (v !== null) return v ? s : null;
  }
  return null;
}
export const allowed = (said: Said[], kind: Subject, target: string, choices: Choice[]): boolean => permission(said, kind, target, choices) !== null;
// Whether those words reach past the chat they were typed in, to one it did not start: "whatever you
// want", "all chats", "the workers", that chat's name, or "that one chat" when the message they answer named
// that chat and no other (`known`: every chat's name).
const OTHERS = /\b(?:whatever|whichever|any(?:thing|one)?|every(?:thing|one)?|all|both|workers?|chats|sessions|agents?|helpers?|them|others?|the rest)\b/i;
const THAT = /\bthat\s+(?:one\s+)?(?:chat|one|session|agent|worker)\b/i;
export function coversChat(s: Said, name: string, known: string[] = []): boolean {
  const named = (t: string, n: string) => names(t, { id: n, words: [n] });
  if ([s.text, s.question ?? ""].some((t) => OTHERS.test(t) || named(t, name))) return true;
  if (!s.before || !THAT.test(s.text)) return false;
  const before = s.before();
  return named(before, name) && !known.some((n) => n !== name && named(before, n));
}
// #endregion
