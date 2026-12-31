// The last lines of an open chat, from its replay log: what the chat map shows in a chat's window.
import type { AppEvent, Phase } from "./app-runner";
import { HIDDEN_STRIP } from "./user-rows.ts";

export type ChatTail = { lines: string[]; phase: Phase; detail: string };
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

type Block = { kind: "user" | "text" | "thinking" | "tool" | "notice"; text: string };
export function tailLines(log: readonly AppEvent[], n: number): string[] {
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
    else if (e.t === "tool_use") put(`t:${e.id}`, "tool", `${e.name} ${toolArg(e.input)}`.trim());
  }
  const out: string[] = [];
  const all = [...blocks.values()];
  for (let i = all.length - 1; i >= 0 && out.length < n; i--) {
    const b = all[i], text = flat(b.text);
    if (!text) continue;
    out.push(b.kind === "text" ? end(text, LINE_MAX) : b.kind === "thinking" ? "…" + text.slice(1 - LINE_MAX) : head(text, LINE_MAX));
  }
  return out.reverse();
}
