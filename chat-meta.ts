// What one transcript line says about its chat: title and folder. Read by the chat list (app-server.ts) and by the
// search index's worker thread (search-worker.ts), so it imports nothing that does work when loaded.
import { HIDDEN_STRIP, shortTitle, stripQuotes } from "./user-rows.ts";

export interface ChatMeta { title: string | null; cwd: string | null; first?: string | null; aiTitle?: string | null; entry?: string | null; short?: string | null }

// A UserPromptSubmit hook that blocks leaves a system/informational record ("UserPromptSubmit
// operation blocked by hook:\n<reason>\n\nOriginal prompt: ..."). The prompt is dropped, no reply
// follows, and the chat showed the message as sent. Returns the one-line error to show, else null.
export function hookBlockNotice(o: { subtype?: unknown; content?: unknown }): string | null {
  if (o.subtype !== "informational" || typeof o.content !== "string") return null;
  const m = o.content.match(/^UserPromptSubmit operation blocked by hook:\s*\n([^\n]*)/);
  if (!m) return null;
  const reason = m[1].trim().slice(0, 200);
  return `Not sent: ${reason || "blocked by a hook"}`;
}
// The prompt such a record says was blocked, without the hidden directives, else null. The CLI writes
// no user row for it, so this record is the only place the message survives.
export function hookBlockedPrompt(o: { subtype?: unknown; content?: unknown }): string | null {
  if (hookBlockNotice(o) === null) return null;
  const c = o.content as string, mark = "\n\nOriginal prompt: ", i = c.indexOf(mark);
  return i < 0 ? null : c.slice(i + mark.length).replace(HIDDEN_STRIP, "").trim() || null;
}

export function metaLine(m: Required<ChatMeta>, line: string): void {
  const open = !m.cwd || !m.first || !m.entry;
  if (!open && !line.includes('"summary"') && (m.aiTitle || !/<title>/i.test(line))) return;
  let o: any; try { o = JSON.parse(line); } catch { return; }
  if (!m.cwd && o.cwd) m.cwd = o.cwd;
  if (!m.entry && o.type === "user" && o.entrypoint) m.entry = String(o.entrypoint);
  if (o.type === "summary" && o.summary) { m.title = String(o.summary).slice(0, 100); }
  if (!m.first && o.type === "user" && o.message) {
    const c = o.message.content;
    let txt = typeof c === "string" ? c : Array.isArray(c) ? c.map((b: any) => (b?.type === "text" ? b.text : "")).join("") : "";
    txt = stripQuotes(txt.replace(HIDDEN_STRIP, "").trim()); // drop the appended <turn-context>/<voice-mode> block
    if (txt && !txt.startsWith("<")) { m.first = txt.replace(/\s+/g, " ").slice(0, 400); m.short = shortTitle(txt); }
  }
  // A first message a hook blocked has no user row: its text is in the block record.
  if (!m.first && o.type === "system") { const txt = hookBlockedPrompt(o); if (txt) { m.first = txt.replace(/\s+/g, " ").slice(0, 400); m.short = shortTitle(txt); } }
  if (!m.aiTitle && o.type === "assistant" && o.message) {
    const c = o.message.content;
    const txt = Array.isArray(c) ? c.map((b: any) => (b?.type === "text" ? b.text : "")).join("") : (typeof c === "string" ? c : "");
    const t = txt.match(/<title>([\s\S]*?)<\/title>/i); // the hidden title the first reply opens with
    if (t && t[1].trim()) m.aiTitle = t[1].replace(/\s+/g, " ").trim().slice(0, 80);
  }
}
