// A chat carried over to another provider: a new chat with the earlier turns copied. Core only, a
// provider plug-in has nothing to implement. One record per new chat holds the turns it shows and,
// until a first turn succeeds, the context its engine gets in front of the next message.
import { takeCircleContext } from "./circles.ts";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import type { AppEvent } from "./app-runner";

export const HANDOFF_MAX = 400_000; // characters of copied context
export type Copied = AppEvent & { copied: true; by?: string }; // by: who wrote a copied reply ("Claude", a provider's label)
export type Handoff = { id: string; source: string; model: string; cwd: string; title: string; events: Copied[]; delivered: boolean; createdAt: number };

let dir = "";
export function setHandoffDir(path: string): void { dir = path; }
const fileOf = (id: string): string => join(dir, `${id}.json`);

export function readHandoff(id: string): Handoff | null {
  if (!dir || !/^[A-Za-z0-9-]{6,}$/.test(id) || !existsSync(fileOf(id))) return null;
  try { return JSON.parse(readFileSync(fileOf(id), "utf8")) as Handoff; }
  catch (e) { console.error(`[handoff] ${id} unreadable:`, (e as Error).message); return null; }
}
function write(h: Handoff): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(`${fileOf(h.id)}.tmp`, JSON.stringify(h), { mode: 0o600 });
  renameSync(`${fileOf(h.id)}.tmp`, fileOf(h.id));
}
export function listHandoffs(): Handoff[] {
  if (!dir) return [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return []; }
  return names.filter((n) => n.endsWith(".json")).flatMap((n) => readHandoff(n.slice(0, -5)) ?? []);
}
export function deleteHandoff(id: string): void { if (readHandoff(id)) unlinkSync(fileOf(id)); }
export function setDelivered(id: string, delivered: boolean): void {
  const h = readHandoff(id);
  if (h && h.delivered !== delivered) write({ ...h, delivered });
}
// A chat that got a new session id (edit and rerun) keeps its copied turns.
export function copyHandoff(from: string, to: string): void {
  const h = readHandoff(from);
  if (h) write({ ...h, id: to });
}

// What a new chat shows of the old one: messages, answers and tool cards. Ids are dropped, so there is
// nothing to edit or delete from.
export function copiedEvents(events: AppEvent[], by = "Claude"): Copied[] {
  const answered = new Set(events.flatMap((e) => (e.t === "ask_done" ? [e.askId] : [])));
  return events.flatMap((e): Copied[] => {
    if (e.t === "user") return [{ t: "user", text: e.text, ...(e.at ? { at: e.at } : {}), copied: true }];
    if (e.t === "text") return [{ ...e, copied: true, by: (e as Partial<Copied>).by ?? by }]; // a copy of a copy keeps its writer
    if (e.t === "tool_use" || e.t === "tool_result" || e.t === "notice" || e.t === "compact" || e.t === "ask_done") return [{ ...e, copied: true }];
    return e.t === "ask" && answered.has(e.askId) ? [{ ...e, copied: true }] : [];
  });
}

export function createHandoff({ by, ...o }: { source: string; model: string; cwd: string; title: string; events: AppEvent[]; by: string }): Handoff {
  const h: Handoff = { ...o, id: crypto.randomUUID(), events: copiedEvents(o.events, by), delivered: false, createdAt: Date.now() };
  write(h);
  return h;
}

// #region context
const IMAGE = /\.(png|jpe?g|gif|webp|heic|bmp|svg)$/i;
const oneLine = (s: string, max: number): string => { const t = s.replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max)}…` : t; };
function userText(text: string): string {
  if (!text.startsWith("Attached files:\n")) return text;
  const [block, ...rest] = text.slice("Attached files:\n".length).split("\n\n");
  const files = block.split("\n").map((f) => (IMAGE.test(f.trim()) ? "[image left out]" : f));
  return ["Attached files:\n" + files.join("\n"), ...rest].join("\n\n");
}

// The turns as text, each starting at a user message. Over the limit the oldest turns are left out.
export function contextText(events: AppEvent[], max = HANDOFF_MAX): string {
  const turns: string[][] = [[]];
  for (const e of events) {
    if (e.t === "user") turns.push([`User: ${userText(e.text)}`]);
    else if (e.t === "text") turns[turns.length - 1].push(`Assistant: ${e.text}`);
    else if (e.t === "tool_use") turns[turns.length - 1].push(`[tool ${e.name}: ${oneLine(JSON.stringify(e.input) ?? "", 200)}]`);
    else if (e.t === "ask") turns[turns.length - 1].push(`[asked: ${oneLine(e.question, 200)}]`);
    else if (e.t === "ask_done") turns[turns.length - 1].push(`[answered: ${oneLine(e.answer, 200)}]`);
  }
  const blocks = turns.filter((t) => t.length).map((t) => t.join("\n\n"));
  let size = 0, from = blocks.length;
  while (from > 0 && size + blocks[from - 1].length + 2 <= max) size += blocks[--from].length + 2;
  // the newest turn alone is over the limit: its end is kept
  const kept = from < blocks.length ? blocks.slice(from) : blocks.slice(-1).map((b) => b.slice(-max));
  const left = blocks.length - kept.length;
  const cut = from === blocks.length && blocks.length > 0;
  return [...(left ? [`[${left} earlier ${left === 1 ? "turn" : "turns"} left out: too long]`] : []), ...(cut ? ["[start of this turn left out: too long]"] : []), ...kept].join("\n\n");
}

// The block put in front of the next message; "" when the engine already has it. Every reader hides it
// (HIDDEN_STRIP); `from` records in the transcript where the chat came from.
export function pendingContext(id: string): string {
  const circle = takeCircleContext(id); // a chat started in a circle of the chat map (circles.ts): a new chat, so no handoff
  if (circle) return circle;
  const h = readHandoff(id);
  if (!h || h.delivered) return "";
  const body = contextText(h.events).replaceAll("</prior-conversation", "<\\/prior-conversation");
  return `<prior-conversation from="${h.source}">\nThis conversation was copied from another chat. Use it as context and do not repeat actions it already did. The new message follows it.\n\n${body}\n</prior-conversation>\n\n`;
}
// #endregion
