// The last lines of an open chat, from its replay log: what the chat map shows in a chat's window.
import type { AppEvent, Phase } from "./app-runner";
import { HIDDEN_STRIP } from "./user-rows.ts";

// What a tool call does to files: the map tints its line and draws the wire's direction by it.
export type Op = "write" | "read";
// What a line is, where it is not plain words: the model's thinking, or tool calls counted in one line.
// The page draws each entry of `ops` as a class of its line.
export type LineKind = "think" | "tool" | "quote" | "";
export type ChatTail = { lines: string[]; ops?: LineKind[]; phase: Phase; detail: string }; // ops: one per line
const LINE_MAX = 140, ARG_MAX = 60;

const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const head = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const end = (s: string, n: number) => (s.length > n ? "…" + s.slice(1 - n) : s); // a reply is read at its newest words

// The one argument that says what a tool call does.
export function toolArg(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  for (const key of ["command", "file_path", "path", "pattern", "url", "query", "description", "prompt", "message", "skill"]) {
    const v = o[key];
    if (typeof v === "string" && v.trim()) return head(flat(v), ARG_MAX);
  }
  return "";
}

const COMMIT = /\bgit\b[^;&|\n]*\scommit\b/;
export function opOf(name: string, input: unknown): Op | null {
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name)) return "write";
  if (/^(Read|Grep|Glob)$/.test(name)) return "read";
  const command = (input as { command?: unknown } | null)?.command;
  return name === "Bash" && typeof command === "string" && COMMIT.test(command) ? "write" : null;
}

const WINDOW = 400, WINDOW_MAX = 6400; // events: a reply streams hundreds of deltas, a chat keeps thousands of events
type Block = { kind: "user" | "text" | "thinking" | "tool" | "notice" | "quote"; text: string };
// Read from the end only: the map asks for every open chat at every poll. The window grows while it holds
// fewer than n lines, as far as WINDOW_MAX where there is more log than that. A block cut by its start
// still ends with its newest words.
// `timeZone`: the reader's, for the clock of a quote.
export function tailRows(log: readonly AppEvent[], n: number, timeZone?: string): { lines: string[]; ops: LineKind[] } {
  for (let size = WINDOW; ; size *= 4) {
    const rows = rowsOf(size < log.length ? log.slice(-size) : log, n, timeZone);
    if (rows.lines.length >= n || size >= log.length || size >= WINDOW_MAX) return rows;
  }
}
// A reply or a thought as lines of the window, each paragraph wrapped from its start, so that the lines
// already shown stay as they are while more arrives. Fenced code is not reasoning: left out.
function wrapped(text: string): string[] {
  const out: string[] = [];
  for (const paragraph of text.replace(/(```|~~~)[\s\S]*?(\1|$)/g, "\n").split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line && line.length + 1 + word.length > LINE_MAX) { out.push(line); line = ""; }
      line = line ? `${line} ${word}` : end(word, LINE_MAX);
    }
    if (line) out.push(line);
  }
  return out;
}
// #region what the chat view does not show as a row, the window does not either
// A harness wrapper that reached a notice ("Automated: <task-notification>"): user-rows.ts skips those.
const HARNESS = /^(?:Automated: )?<[a-z][a-z_-]*[ >]/;
// A task's "started" line once a later one says how it ended (main.tsx settledTasks).
const taskLabel = (t: string) => /^Background command "([\s\S]*)" (?:completed|failed|was stopped|stopped)[^"]*$/.exec(t)?.[1] ?? t;
function settled(log: readonly AppEvent[]): Set<AppEvent> {
  const out = new Set<AppEvent>(), done = new Set<string>();
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (e.t !== "notice" || e.kind !== "task") continue;
    const key = taskLabel(e.text);
    if (e.status && e.status !== "started") done.add(key); else if (done.has(key)) out.add(e);
  }
  return out;
}
// #endregion
// "mcp__chats__message_chat" is message_chat.
const toolName = (call: string) => call.split(" ")[0].replace(/^mcp__.+__/, "");
function rowsOf(log: readonly AppEvent[], n: number, timeZone?: string): { lines: string[]; ops: LineKind[] } {
  const over = settled(log);
  const clock = (at: number) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(timeZone ? { timeZone } : {}) });
  const blocks = new Map<string, Block>(); // in the order each first appeared
  let serial = 0;
  const put = (key: string, kind: Block["kind"], text: string) => {
    const b = blocks.get(key);
    if (b) b.text = text; else blocks.set(key, { kind, text });
  };
  for (const e of log) {
    if (e.t === "user") put(`u${serial++}`, "user", e.text.replace(HIDDEN_STRIP, "").trim().split("\n")[0]);
    else if (e.t === "notice") {
      if (over.has(e)) continue;
      // the person's own words that came with it: one marked line each, over the chat's text
      for (const q of e.quotes ?? []) put(`q${serial++}`, "quote", `Quote · ${q.user} ${clock(q.at)}`);
      if (!HARNESS.test(e.text.trim())) put(`n${serial++}`, "notice", e.kind === "skill" ? `Loaded skill ${e.text}` : e.text);
    }
    else if (e.t === "text" || e.t === "thinking") put(e.bid ? `${e.t}:${e.bid}` : `b${serial++}`, e.t, e.text);
    else if (e.t === "text_delta" || e.t === "thinking_delta") {
      const kind = e.t === "text_delta" ? "text" : "thinking", key = `${kind}:${e.bid ?? ""}`;
      put(key, kind, (blocks.get(key)?.text ?? "") + e.text);
    } else if (e.t === "tool_start" || e.t === "tool_use") put(`t:${e.id}`, "tool", e.name);
  }
  // newest first, turned round at the end
  const out: string[] = [], ops: LineKind[] = [];
  const add = (line: string, kind: LineKind) => { if (out.length < n) { out.push(line); ops.push(kind); } };
  let calls: string[] = [];
  const counted = () => {
    if (!calls.length) return;
    const count = new Map<string, number>();
    for (const name of calls.reverse()) count.set(name, (count.get(name) ?? 0) + 1);
    add(head([...count].map(([name, k]) => `${name} ${k}`).join(" · "), LINE_MAX), "tool");
    calls = [];
  };
  const all = [...blocks.values()];
  for (let i = all.length - 1; i >= 0 && out.length < n; i--) {
    const b = all[i];
    if (b.kind === "tool") { calls.push(toolName(b.text)); continue; }
    if (!flat(b.text)) continue; // redacted thinking holds no words
    counted();
    if (b.kind === "text" || b.kind === "thinking") for (const line of wrapped(b.text).reverse()) add(line, b.kind === "thinking" ? "think" : "");
    else add(head(flat(b.text), LINE_MAX), b.kind === "quote" ? "quote" : "");
  }
  counted();
  return { lines: out.reverse(), ops: ops.reverse() };
}
export const tailLines = (log: readonly AppEvent[], n: number): string[] => tailRows(log, n).lines;
