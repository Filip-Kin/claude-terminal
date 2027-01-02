// The one fold from a chat's events to its rows, apart from the page so that the pre-load worker folds too.
import { HIDDEN_STRIP } from "../user-rows.ts";

// #region types
export type AppEvent =
  | { t: "init"; sessionId: string; model: string; plan?: string; cwd: string; _seq?: number }
  | { t: "text"; text: string; bid?: string; at?: number; _seq?: number }
  | { t: "text_delta"; text: string; bid?: string; at?: number; _seq?: number }
  | { t: "thinking"; text: string; bid?: string; at?: number; _seq?: number }
  | { t: "thinking_delta"; text: string; bid?: string; at?: number; _seq?: number }
  | { t: "thinking_progress"; tokens: number; bid?: string; _seq?: number }
  | { t: "tool_use"; id: string; name: string; input: unknown; _seq?: number }
  | { t: "tool_result"; id: string; content: unknown; isError: boolean; _seq?: number }
  | { t: "agent_progress"; id: string; tokens?: number; toolUses?: number; durationMs?: number; lastTool?: string; subagentType?: string; description?: string; _seq?: number }
  | { t: "compact"; trigger: string; preTokens?: number; postTokens?: number; durationMs?: number; _seq?: number }
  | { t: "compacting"; active: boolean; _seq?: number }
  | { t: "ask"; askId: string; question: string; options: { label: string; description?: string }[]; multiSelect?: boolean; allowText?: boolean; code?: string; approval?: boolean; _seq?: number }
  | { t: "ask_done"; askId: string; answer: string; _seq?: number }
  | { t: "widget"; widgetId: string; plugin: string; widget: string; props: Record<string, unknown>; title?: string; _seq?: number }
  | { t: "widget_done"; widgetId: string; result: { data: unknown } | { cancelled: true }; _seq?: number }
  | { t: "user"; text: string; cid?: string; midTurn?: boolean; uuid?: string; held?: boolean; wait?: "compact"; ranOn?: { model: string; plan: string }; released?: boolean; _seq?: number }
  | { t: "convs" }                                                     // the chat list changed (a chat was created): refresh the sidebar
  | { t: "result"; subtype: string; sessionId: string; costUsd: number; usage?: TurnUsage; _seq?: number }
  | { t: "notice"; kind: "task" | "peer" | "info" | "skill" | "error"; text: string; full?: string; from?: string; status?: string; quotes?: UserQuote[]; _seq?: number } // full: the whole text, when text is a cut line
  | { t: "busy"; busy: boolean; _seq?: number }
  | { t: "error"; message: string; _seq?: number }
  | { t: "plan_reauth"; plan: string; name: string; provider?: string; _seq?: number } // this chat's plan needs a sign-in
  | { t: "closed"; _seq?: number }
  | { t: "hello"; epoch: string; seq: number; resync: boolean }        // first frame of every stream: the log's identity + cursor
  | { t: "hb" }                                                        // liveness, every 15s while the socket is up
  | { t: "status"; phase: Phase; since: number; detail?: string; _seq?: number } // what the runner is doing, from the SDK's own events
  | { t: "block_end"; bid: string; _seq?: number }                     // a streamed block finished (exact end of a thinking timer)
  | { t: "context"; used: number; max?: number; _seq?: number }        // context occupancy, from the usage on each assistant message
  | { t: "model"; model: string; _seq?: number }                       // the model this conversation runs on
  | { t: "pick"; plan?: string; model?: string; effort?: string; _seq?: number } // the chat switched itself: from its next turn
  | { t: "plan"; plan: string; _seq?: number }                         // the plan the live process runs on
  | { t: "effort"; effort: string; _seq?: number }                     // the Claude effort pick a turn started on
  | { t: "agent_done"; id: string; status: "completed" | "failed" | "stopped"; summary?: string; _seq?: number }; // a background subagent finished
export type Phase = "starting" | "waiting" | "thinking" | "writing" | "tool" | "retrying" | "limited" | "compacting" | "idle";

export type TurnUsage = { input: number; output: number; thinking: number; cacheCreate: number; cacheRead: number; context: number; total: number; costUsd: number; durationMs: number };
export type UserQuote = { user: string; words: string; context?: string; asked?: boolean; at: number; chat: string; chatId?: string; via?: string[] };
// What a send carries, kept with a refused message so a bypass can send it again.
export type SendBody = { text: string; resume?: string; model?: string; effort?: string; plan?: string; cwd?: string; cid?: string; voice?: boolean; circle?: string };
export type Item =
  | { kind: "user"; text: string; at?: number; copied?: boolean; midTurn?: boolean; uuid?: string; held?: boolean; wait?: "compact"; ranOn?: { model: string; plan: string } } // wait: held for a compaction; held: waiting for the running answer to end, then runs on the new model or plan pick
  | { kind: "assistant"; by?: string; text: string; at?: number; usage?: TurnUsage; bid?: string; thought?: Extract<Item, { kind: "thinking" }> } // thought: view only, see showStatusThoughts
  | { kind: "thinking"; text: string; at?: number; tokens?: number; started?: number; elapsed?: number; _peak?: number; _base?: number; bid?: string }
  | { kind: "tool"; id: string; name: string; input: unknown; result?: unknown; isError?: boolean; progress?: { tokens?: number; toolUses?: number; durationMs?: number; lastTool?: string }; done?: "completed" | "failed" | "stopped" }
  | { kind: "ask"; askId: string; question: string; options: { label: string; description?: string }[]; multiSelect?: boolean; allowText?: boolean; code?: string; approval?: boolean; answered?: string }
  | { kind: "widget"; widgetId: string; plugin: string; widget: string; props: Record<string, unknown>; title?: string; result?: { data: unknown } | { cancelled: true } }
  | { kind: "notice"; noticeKind: "task" | "peer" | "info" | "skill" | "error"; text: string; full?: string; from?: string; status?: string; quotes?: UserQuote[] }
  | { kind: "reauth"; plan: string; name: string; provider?: string } // sign-in card for a plan whose token died
  | { kind: "ration"; text: string; provider: string; model: string; body: SendBody } // a message the ration refused: the owner's Bypass card
  | { kind: "compact"; savedTokens?: number; durationMs?: number; pctBefore?: number; pctAfter?: number };
// #endregion

export const DEFAULT_CTX = 200_000; // fallback window for the estimated context gauge

// Strip machine-added noise from a user turn before it's shown or compared: the hidden voice-mode
// directive we append to voice turns, and the harness's "[Image: original …]" attachment note. Done
// on the client so the directive never leaks into a bubble and so optimistic vs echoed turns match
// for dedup, regardless of whether the server build already strips them.
export function sanitizeUserText(t: string): string {
  return (t || "")
    .replace(HIDDEN_STRIP, "")
    .replace(/\s*\[Image[^\]]*\]\s*/g, " ")
    .trim();
}

// A loaded skill is injected as a user message starting with "Base directory for this skill:
// <path>/<name>". Pull the skill name out so we can show a small card instead of the raw file.
function skillLoadName(txt: string): string | null {
  if (!txt || !txt.startsWith("Base directory for this skill:")) return null;
  const m = /^Base directory for this skill:\s*(.+)$/m.exec(txt);
  if (!m) return null;
  const p = m[1].trim().replace(/[/\\]+$/, "");
  return p.split(/[/\\]/).pop() || p;
}

// The active conversation's real window, so a compaction card (reduced in applyEvent, which has no
// conversation id in scope) shows a sensible percentage. Updated whenever the active gauge refreshes.
let activeCtxMax = DEFAULT_CTX;
// A compaction card is reduced with no conversation id in scope: whose window its percentages are of.
export const foldFor = (ctxMax: number): void => { activeCtxMax = ctxMax; };

// Freeze every live thinking block (one with a start and no end). The normal path is an exact
// block_end from the stream; this covers the turn ending or the socket dying without one.
export function freezeOpen(items: Item[], all = false): Item[] {
  let out: Item[] | null = null;
  for (let i = items.length - 1; i >= 0 && (all || i >= items.length - 20); i--) {
    const it = items[i];
    if (it.kind === "thinking" && it.started && it.elapsed == null) { out = out || items.slice(); out[i] = { ...it, elapsed: Date.now() - it.started }; }
  }
  return out || items;
}
// Index of the streamed block with this id, searching back from the end. Blocks are addressed as
// <message id>:<block index> straight from the API stream, so a delta always finds ITS block no
// matter what landed after it: a tool card, a task notice, a message from another device. Nothing
// can split a paragraph any more, because nothing else is that block. That single property retires
// the queued-message pinning, the "async notice" skip and the "which item is open" guessing that
// used to live here.
export function findBlock(items: Item[], bid: string): number {
  for (let i = items.length - 1; i >= 0 && i >= items.length - 40; i--) {
    const it = items[i];
    if ((it.kind === "assistant" || it.kind === "thinking") && it.bid === bid) return i;
  }
  return -1;
}

// The one fold from events to items. Pure and order-preserving: everything appends, deltas grow
// their own block by id, and the few events that update an existing item (tool results, subagent
// progress, ask answers, usage stamps) find it by its own id.
export function applyEvent(items: Item[], e: AppEvent): Item[] {
  const out = foldEvent(items, e);
  // A message carried over from another chat (server: provider-handoff.ts) is marked: read-only.
  const last = out[out.length - 1];
  const { copied, by } = e as { copied?: boolean; by?: string };
  if (copied && out.length > items.length && last.kind === "user") out[out.length - 1] = { ...last, copied: true };
  if (by && out.length > items.length && last.kind === "assistant") out[out.length - 1] = { ...last, by }; // not this chat's provider wrote it
  return out;
}
const when = (e: { at?: number }) => (e.at ? { at: e.at } : {});
function foldEvent(items: Item[], e: AppEvent): Item[] {
  switch (e.t) {
    case "user": {
      // A loaded skill arrives as a user message that dumps the whole skill file. Render a compact card.
      const sk = skillLoadName(e.text);
      if (sk) return [...items, { kind: "notice", noticeKind: "skill", text: sk }];
      return [...items, { kind: "user", text: sanitizeUserText(e.text), ...when(e), ...(e.midTurn ? { midTurn: true } : {}), ...(e.uuid ? { uuid: e.uuid } : {}), ...(e.held ? { held: true } : {}), ...(e.held && e.wait ? { wait: e.wait } : {}), ...(e.ranOn ? { ranOn: e.ranOn } : {}) }];
    }
    case "text":
    case "text_delta": {
      if (e.bid) {
        const i = findBlock(items, e.bid);
        if (i >= 0) { const c = items.slice(); const it = c[i] as Extract<Item, { kind: "assistant" }>; c[i] = { ...it, text: it.text + e.text, ...when(e) }; return c; }
        return [...freezeOpen(items), { kind: "assistant", text: e.text, bid: e.bid, ...when(e) }];
      }
      // No block id (synthetic text, or an older producer): grow the last bubble if it is one.
      const last = items[items.length - 1];
      if (e.t === "text_delta" && last && last.kind === "assistant") { const c = items.slice(); c[c.length - 1] = { ...last, text: last.text + e.text, ...when(e) }; return c; }
      return [...freezeOpen(items), { kind: "assistant", text: e.text, ...when(e) }];
    }
    case "thinking_delta": {
      const i = e.bid ? findBlock(items, e.bid) : (items[items.length - 1]?.kind === "thinking" ? items.length - 1 : -1);
      if (i >= 0) { const c = items.slice(); const it = c[i] as Extract<Item, { kind: "thinking" }>; c[i] = { ...it, text: it.text + e.text, ...when(e) }; return c; }
      return [...freezeOpen(items), { kind: "thinking", text: e.text, started: Date.now(), bid: e.bid, ...when(e) }];
    }
    case "thinking_progress": {
      // estimated_tokens resets across thinking sub-segments (goes up, then drops back on a new
      // segment). Track the running peak per segment and carry a base of prior peaks so the
      // displayed count is a monotonic total for the whole block, not the instantaneous reading.
      const v = e.tokens || 0;
      const i = e.bid ? findBlock(items, e.bid) : (items[items.length - 1]?.kind === "thinking" ? items.length - 1 : -1);
      if (i >= 0) {
        const it = items[i] as Extract<Item, { kind: "thinking" }>;
        const peak = it._peak || 0, base = it._base || 0;
        const nextBase = v < peak ? base + peak : base; // reset detected -> bank the last peak
        const c = items.slice(); c[i] = { ...it, _base: nextBase, _peak: v, tokens: nextBase + v }; return c;
      }
      return [...freezeOpen(items), { kind: "thinking", text: "", tokens: v, _base: 0, _peak: v, started: Date.now(), bid: e.bid }];
    }
    case "thinking": return [...freezeOpen(items), { kind: "thinking", text: e.text, bid: e.bid, ...when(e) }];
    case "tool_use": return [...freezeOpen(items), { kind: "tool", id: e.id, name: e.name, input: e.input }];
    case "agent_progress": {
      // Attach live subagent progress to its Task tool card (matched by tool_use id).
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (it.kind === "tool" && it.id === e.id) { const c = items.slice(); c[i] = { ...it, progress: { tokens: e.tokens, toolUses: e.toolUses, durationMs: e.durationMs, lastTool: e.lastTool } }; return c; }
      }
      return items; // the Task tool_use card hasn't arrived yet -> ignore
    }
    case "agent_done": {
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (it.kind === "tool" && it.id === e.id) { const c = items.slice(); c[i] = { ...it, done: e.status }; return c; }
      }
      return items;
    }
    case "tool_result": {
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (it.kind === "tool" && it.id === e.id && it.result === undefined) {
          const c = items.slice(); c[i] = { ...it, result: e.content, isError: e.isError }; return c;
        }
      }
      return items;
    }
    case "compact": {
      // Build the persistent "freed Nk tokens" card straight from the SDK's compact_metadata (works
      // for manual AND auto compaction, live or replayed — no fragile post-hoc context diffing).
      const saved = e.preTokens != null && e.postTokens != null ? Math.max(0, e.preTokens - e.postTokens) : 0;
      const max = activeCtxMax;
      const pctBefore = max && e.preTokens != null ? (e.preTokens / max) * 100 : undefined;
      const pctAfter = max && e.postTokens != null ? (e.postTokens / max) * 100 : undefined;
      return [...items, { kind: "compact", savedTokens: saved || undefined, durationMs: e.durationMs, pctBefore, pctAfter }];
    }
    case "notice": return [...items, { kind: "notice", noticeKind: e.kind, text: e.text, ...(e.full ? { full: e.full } : {}), ...(e.quotes ? { quotes: e.quotes } : {}), from: e.from, status: e.status }];
    case "plan_reauth": return [...items, { kind: "reauth", plan: e.plan, name: e.name, ...(e.provider ? { provider: e.provider } : {}) }];
    case "result": {
      // Stamp the turn's real token usage onto the most recent assistant block so the summary can
      // show it (output = tokens Claude actually generated, incl. thinking + tool-call args).
      const done = freezeOpen(items);
      if (!e.usage) return done;
      for (let i = done.length - 1; i >= 0; i--) { if (done[i].kind === "assistant") { const c = done.slice(); c[i] = { ...(c[i] as Extract<Item, { kind: "assistant" }>), usage: e.usage }; return c; } }
      return done;
    }
    case "ask": {
      if (items.some((it) => it.kind === "ask" && it.askId === e.askId)) return items; // de-dupe (transcript + live)
      return [...items, { kind: "ask", askId: e.askId, question: e.question, options: e.options, multiSelect: e.multiSelect, allowText: e.allowText, code: e.code, approval: e.approval }];
    }
    case "ask_done": {
      const idx = items.findIndex((it) => it.kind === "ask" && it.askId === e.askId);
      if (idx < 0) return items;
      const c = items.slice(); c[idx] = { ...(c[idx] as Extract<Item, { kind: "ask" }>), answered: e.answer }; return c;
    }
    case "widget": {
      if (items.some((it) => it.kind === "widget" && it.widgetId === e.widgetId)) return items; // de-dupe (transcript + live)
      return [...items, { kind: "widget", widgetId: e.widgetId, plugin: e.plugin, widget: e.widget, props: e.props || {}, ...(e.title ? { title: e.title } : {}) }];
    }
    case "widget_done": {
      const idx = items.findIndex((it) => it.kind === "widget" && it.widgetId === e.widgetId);
      if (idx < 0) return items;
      const c = items.slice(); c[idx] = { ...(c[idx] as Extract<Item, { kind: "widget" }>), result: e.result }; return c;
    }
    default: return items; // init/busy/status/context/model/hello/hb/compacting/closed/error/tool_start carry no item
  }
}
