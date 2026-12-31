// The last lines of an open chat, from its replay log: what the chat map shows in a chat's window.
import type { AppEvent, Phase } from "./app-runner";
import { HIDDEN_STRIP } from "./user-rows.ts";

// What a tool call does to files: the map tints its line and draws the wire's direction by it.
export type Op = "write" | "read";
export type ChatTail = { lines: string[]; ops?: (Op | "")[]; phase: Phase; detail: string }; // ops: one per line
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

const WINDOW = 400; // events: a reply streams hundreds of deltas, a chat keeps thousands of events
type Block = { kind: "user" | "text" | "thinking" | "tool" | "notice"; text: string; op?: Op | null };
// Read from the end only: the map asks for every open chat at every poll. The window grows while it holds
// fewer than n lines. A block cut by its start still ends with its newest words, which is what a line shows.
export function tailRows(log: readonly AppEvent[], n: number): { lines: string[]; ops: (Op | "")[] } {
  for (let size = WINDOW; ; size *= 4) {
    const rows = rowsOf(size < log.length ? log.slice(-size) : log, n);
    if (rows.lines.length >= n || size >= log.length) return rows;
  }
}
function rowsOf(log: readonly AppEvent[], n: number): { lines: string[]; ops: (Op | "")[] } {
  const blocks = new Map<string, Block>(); // in the order each first appeared
  let serial = 0;
  const put = (key: string, kind: Block["kind"], text: string) => {
    const b = blocks.get(key);
    if (b) b.text = text; else blocks.set(key, { kind, text });
  };
  for (const e of log) {
    if (e.t === "user") put(`u${serial++}`, "user", e.text.replace(HIDDEN_STRIP, "").trim().split("\n")[0]);
    else if (e.t === "notice") put(`n${serial++}`, "notice", e.text);
    else if (e.t === "text" || e.t === "thinking") put(e.bid ? `${e.t}:${e.bid}` : `b${serial++}`, e.t, e.text);
    else if (e.t === "text_delta" || e.t === "thinking_delta") {
      const kind = e.t === "text_delta" ? "text" : "thinking", key = `${kind}:${e.bid ?? ""}`;
      put(key, kind, (blocks.get(key)?.text ?? "") + e.text);
    } else if (e.t === "tool_start") { if (!blocks.has(`t:${e.id}`)) put(`t:${e.id}`, "tool", e.name); }
    else if (e.t === "tool_use") { put(`t:${e.id}`, "tool", `${e.name} ${toolArg(e.input)}`.trim()); blocks.get(`t:${e.id}`)!.op = opOf(e.name, e.input); }
  }
  const out: string[] = [], ops: (Op | "")[] = [];
  const all = [...blocks.values()];
  for (let i = all.length - 1; i >= 0 && out.length < n; i--) {
    const b = all[i], text = flat(b.text);
    if (!text) continue;
    ops.push(b.op ?? "");
    out.push(b.kind === "text" ? end(text, LINE_MAX) : b.kind === "thinking" ? "…" + text.slice(1 - LINE_MAX) : head(text, LINE_MAX));
  }
  return { lines: out.reverse(), ops: ops.reverse() };
}
export const tailLines = (log: readonly AppEvent[], n: number): string[] => tailRows(log, n).lines;
