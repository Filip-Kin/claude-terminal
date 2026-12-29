// What the person last said about a chat's plan, model or effort: the check in front of switch_chat
// (chats.ts). Only words a person typed count: rows the browser stamped as human (user-rows.ts) and the
// answers given on an ask_user card. Another chat's message, a trigger, a spawn brief and the model's own
// text are never read. The newest message that says something on the subject decides, so "stay on Shared"
// ends an earlier "switch as you like". A pattern check, not a reader: what it cannot place is no
// permission, and the chat asks with ask_user.
import { transcriptLines } from "./transcript-lines.ts";
import { HIDDEN_STRIP, textOfContent } from "./user-rows.ts";

export type Subject = "plan" | "model" | "effort";
export type Said = { text: string; at: number; question?: string }; // question: the card this answers
export type Choice = { id: string; words: string[] }; // the words that name it in a sentence

// #region reading
const PASTED = /<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\b[^>]*>/g;
export const typedText = (raw: string): string => raw.replace(HIDDEN_STRIP, "").replace(PASTED, "").trim();
type Row = { type?: string; timestamp?: string; isMeta?: boolean; origin?: { kind?: string }; message?: { content?: unknown }; attachment?: { type?: string; prompt?: unknown; origin?: { kind?: string } } };
export async function saidIn(path: string): Promise<Said[]> {
  const out: Said[] = [];
  for (const line of (await transcriptLines(path)).lines) {
    if (!line.includes('"human"')) continue;
    let o: Row;
    try { o = JSON.parse(line) as Row; } catch { continue; /* half-written last line */ }
    const queued = o.type === "attachment" && o.attachment?.type === "queued_command" ? o.attachment : null; // sent while a turn ran
    if ((queued ? queued.origin ?? o.origin : o.type === "user" ? o.origin : null)?.kind !== "human") continue;
    const text = typedText(textOfContent(queued ? queued.prompt : o.message?.content));
    if (text) out.push({ text, at: Date.parse(o.timestamp ?? "") || 0 });
  }
  return out;
}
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
function judge(said: Said, target: string, choices: Choice[], about: (s: string) => boolean): Verdict {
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
// want", "all chats", "the workers", or that chat's name.
const OTHERS = /\b(?:whatever|whichever|any(?:thing|one)?|every(?:thing|one)?|all|both|workers?|chats|sessions|agents?|helpers?|them|others?|the rest)\b/i;
export const coversChat = (s: Said, name: string): boolean => [s.text, s.question ?? ""].some((t) => OTHERS.test(t) || names(t, { id: name, words: [name] }));
// #endregion
