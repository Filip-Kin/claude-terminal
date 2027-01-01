// app-runner.ts
// Drives Claude Code headlessly via the Claude Agent SDK for the chat-app front-end.
// One live Conversation (an open SDK `query()` in streaming-input mode) per open chat.
// The SDK writes to the same ~/.claude/projects/<enc-cwd>/<session-id>.jsonl store the
// interactive CLI uses, so an app conversation resumes in a terminal tab and vice versa.
//
// Auth: inherits the box's Claude login (claude.ai subscription, apiKeySource "none") —
// no ANTHROPIC_API_KEY needed. Verified live 2026-08-26.

import { browserPrompt, browserRenamed, browserTools } from "./browser";
import { terminalPrompt, terminalReady, terminalRenamed, terminalServer } from "./terminal";
import { CHAT_ENV, memoryPrompt } from "./memory";
import { query, createSdkMcpServer, tool, type SDKMessage, type SDKUserMessage, type Query, type McpServerConfig, type McpServerStatus, type EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { armResume, cancelResume } from "./subscription-resume.ts";
import { mcpServersForQuery } from "./app-mcp.ts";
import { copyHandoff, pendingContext, setDelivered } from "./provider-handoff.ts";
import { claudeSkills } from "./provider-claude-config.ts";
import { ChatHooks, contextBlock, type HookAnswer } from "./provider-hooks.ts";
import { copyCheckpoints, restoreFiles, saveBefore } from "./provider-checkpoints.ts";
import { configDir, instructionFiles, providerInstructions, type MemoryAccess } from "./provider-instructions.ts";
import { SETUP_MAX_MS, SETUP_MAX_TOOL_CALLS, SETUP_OVER, setupBudget, type SetupBudget } from "./provider-setup.ts";
import { hookBlockNotice, hookBlockedPrompt } from "./chat-meta.ts";
export { hookBlockNotice, hookBlockedPrompt };
import { tailRows, type ChatTail } from "./chat-tail.ts";
import { classifyUserRow, HIDDEN_STRIP, noticeBody, noticeOf, RESUME_PROMPT_RE, skillLoadName, textOfContent, type RowState } from "./user-rows.ts";
import { defuse, guardQuotes, leadingQuotes, quotesRenamed, shown, type ShownQuote } from "./user-quotes.ts";
import { sessionHolders, heldMessage } from "./session-lock.ts";
import { transcriptLines } from "./transcript-lines.ts";
import { typedText, type Said } from "./user-asks.ts";
import { chatPlanEnv, recordSessionPlan, refreshExpiringPlans, isLoginPlan, loginDir, planName, planHome, planToken, planTokenStale, planTokenExpiry, readPlan, readPlans, setPlan, usablePlan, usableProviderPlan, type PlanId } from "./plan.ts";
import { bridgeMcp, type McpBridge } from "./mcp-bridge.ts";
import { CHATS_PROMPT, chatsServer } from "./chats.ts";
import { appNotices } from "./chat-notices.ts";
import { projectIconsHost, PROJECT_COLORS } from "./project-icons.ts";
import { appCardsFile, cardsRenamed, cardUpdateCommand, pinCard, resolveCardProject, unpinCard } from "./cards.ts";
import { followLimits } from "./provider-ration.ts";
import { makeUsageCache } from "./usage-cache.ts";
import { chatRenamed, type Tokens } from "./self-usage.ts";
import { loginExpiresSoon, renewLogin } from "./login-renew.ts";
import { fetchSharedUsage, readSharedToken, usageSource } from "./shared-usage-token.ts";
import { mergeStatus, spawnQueryOpts, type LiveStatus } from "./app-sessions.ts";
import { sameProcess } from "./session-lock.ts";
import { ChatRegistry } from "./chat-registry.ts";
import { pluginMcpServers, pluginHooks, pluginPrompt, widgetSpec, providerForModel, providerForSession, sharedPlan, approvalCards, preToolHooks, postToolHooks, needsApproval, type LoadedProvider, type GateAgent, type GateCall, type ProviderPrompt, type WidgetResult } from "./plugins.ts";

// Turn logging, paired with the "[turn] accept" lines app-server writes. An accept with no matching
// done/error/closed is a turn the runner swallowed; a done with the user still seeing nothing points at
// delivery (SSE) instead. Same one-line key=value shape so both are greppable together.
function tlog(event: string, fields: Record<string, unknown>): void {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== "") parts.push(`${k}=${v}`);
  console.log(`[turn] ${event}${parts.length ? " " + parts.join(" ") : ""}`);
}

// Compaction metadata, from either shape. The live SDK message carries `compact_metadata` with
// snake_case fields; the .jsonl transcript writes the SAME event as `compactMetadata` with
// camelCase fields. Reading only one shape is why a replayed/reloaded compaction lost its numbers
// and fell back to a bare "conversation compacted" line instead of the "freed Nk tokens" card.
// #region hook-blocked prompts
// The same as a notice event, with the whole reason behind it when the line is cut.
function hookBlockBody(o: { subtype?: unknown; content?: unknown }): { text: string; full?: string } {
  const reason = String(o.content).replace(/^[^\n]*\n/, "").split("\n\nOriginal prompt: ")[0].trim();
  const text = hookBlockNotice(o)!;
  return noticeBody(text, reason ? `Not sent: ${reason}` : text);
}
// #endregion

function compactMeta(o: any): { trigger: "manual" | "auto"; preTokens?: number; postTokens?: number; durationMs?: number } {
  const md = o?.compact_metadata || o?.compactMetadata || {};
  const num = (...vals: unknown[]): number | undefined => { for (const v of vals) if (typeof v === "number" && isFinite(v)) return v; return undefined; };
  return {
    trigger: md.trigger === "manual" ? "manual" : "auto",
    preTokens: num(md.pre_tokens, md.preTokens),
    postTokens: num(md.post_tokens, md.postTokens),
    durationMs: num(md.duration_ms, md.durationMs),
  };
}

// #region normalized events (one shape for live SDK output AND replayed .jsonl history)
export type AppEvent =
  | { t: "init"; sessionId: string; model: string; cwd: string; plan?: PlanId }
  // at (text, thinking and user): when it was written, in ms. The page shows it under the message; on a delta the last one counts.
  | { t: "text"; text: string; bid?: string; at?: number }
  | { t: "text_delta"; text: string; bid?: string; at?: number } // streamed token (includePartialMessages)
  | { t: "thinking"; text: string; bid?: string; at?: number }
  | { t: "thinking_delta"; text: string; bid?: string; at?: number } // streamed thinking token (when content is exposed)
  | { t: "thinking_progress"; tokens: number; bid?: string } // thinking is happening but text is redacted (subscription auth): show progress
  | { t: "tool_use"; id: string; name: string; input: unknown }
  // A tool call has STARTED (content_block_start), emitted the moment the model begins writing
  // the call rather than when the aggregated message lands. tool_use above carries the complete
  // input and can trail it by seconds on a big argument, which is too late for voice mode to
  // tell "narration before a tool call" from "the actual answer".
  | { t: "tool_start"; id: string; name: string }
  | { t: "title"; title: string } // AI title for the conversation, parsed from the first turn's leading <title>
  | { t: "tool_result"; id: string; content: unknown; isError: boolean }
  | { t: "agent_progress"; id: string; tokens?: number; toolUses?: number; durationMs?: number; lastTool?: string; subagentType?: string; description?: string } // live subagent progress, keyed by the Task tool_use id
  | { t: "compact"; trigger: "manual" | "auto"; preTokens?: number; postTokens?: number; durationMs?: number } // a compaction finished; metadata drives the "freed Nk" card
  | { t: "compacting"; active: boolean } // compaction started/stopped (drives the progress banner, incl. auto-compaction)
  | { t: "ask"; askId: string; question: string; options: { label: string; description?: string }[]; multiSelect?: boolean; allowText?: boolean } // Claude asks with tappable options (optionally multi-select / free-text)
  | { t: "ask_done"; askId: string; answer: string } // an ask was answered (or cancelled)
  | { t: "widget"; widgetId: string; plugin: string; widget: string; props: Record<string, unknown>; title?: string } // a plug-in widget card waits for the person (show_widget or a plug-in tool)
  | { t: "widget_done"; widgetId: string; result: WidgetResult } // the widget was submitted or cancelled
  | { t: "user"; text: string; at?: number; cid?: string; midTurn?: boolean; uuid?: string; held?: boolean; wait?: "compact"; ranOn?: { model: string; plan: PlanId }; released?: boolean } // wait: held for a compaction, not for the answer; released: held for one, sent on now; an echoed user turn; cid = the sender's client id, so it can match its own echo exactly; midTurn = sent while a turn was running (folded into it, not a turn of its own)
  // Real token accounting for the turn (from the SDK result message): output = tokens Claude
  // actually generated this turn (thinking + text + tool-call args); in/cacheRead = context read.
  | { t: "result"; subtype: string; sessionId: string; costUsd: number; usage?: TurnUsage; error?: string } // error: why a turn stopped, as its engine says it
  // A background/peer event surfaced in the thread: a subagent task settling, or a message from
  // another of Filip's running sessions (peer-send-message). kind drives how it renders.
  | { t: "notice"; kind: "task" | "peer" | "info" | "skill" | "error"; text: string; full?: string; from?: string; status?: string; quotes?: ShownQuote[] } // full: the whole text, when text shows only part; quotes: the person's words that came with it
  | { t: "busy"; busy: boolean }
  | { t: "error"; message: string }
  // This chat's plan needs a sign-in (token dead and not renewable): the client shows a sign-in card.
  | { t: "plan_reauth"; plan: string; name: string; provider?: string } // provider: a model provider's plan (absent: Claude)
  | { t: "closed" }
  // First frame on every SSE: which live log this is and how far it has got. A client that carries a
  // cursor from a different epoch (the runner restarted) is told to reload rather than fold a stale
  // tail. Never logged, no _seq.
  | { t: "hello"; epoch: string; seq: number; resync: boolean }
  // Liveness. The old keepalive was an SSE comment, and comments never reach JavaScript, so the client
  // had no way to know a stream had died and guessed with a timer instead. A data frame it can see.
  | { t: "hb" }
  // What the runner is doing right now, from the SDK's own events: starting the subprocess, waiting on
  // the API, thinking, writing, in a tool, retrying an API error, rate-limited, compacting, idle.
  // One bit of `busy` could not answer "is it still thinking", this can.
  | { t: "status"; phase: Phase; since: number; detail?: string }
  // A content block finished streaming. Exact end of a thinking block, instead of "whenever the next
  // unrelated event happens to land".
  | { t: "block_end"; bid: string }
  // Context window occupancy, from the usage the API reports on every assistant message. One source.
  | { t: "context"; used: number; max?: number }
  // The model this conversation runs on: at init, and whenever it is switched.
  | { t: "model"; model: string }  // a turn started on this model
  | { t: "plan"; plan: PlanId }      // a turn started on this plan
  | { t: "effort"; effort: EffortChoice } // a Claude turn started on this effort pick
  | { t: "pick"; plan?: PlanId; model?: string; effort?: EffortChoice } // switch_chat set these for the next turn: a page keeps sending its own picks otherwise
  // A background subagent finished. Its Task tool_result was only a launch ack, so without this the
  // card said "Running" forever after the work was done.
  | { t: "agent_done"; id: string; status: "completed" | "failed" | "stopped"; summary?: string };

export type Phase = "starting" | "waiting" | "thinking" | "writing" | "tool" | "retrying" | "limited" | "compacting" | "idle";

// Per-run token usage (since the last idle). output = tokens generated across ALL models this run
// (main loop + Task subagents, from modelUsage), so it isn't undercounted by tool/subagent work;
// thinking is the exact reasoning subset; context = tokens read to answer (mostly cached history);
// durationMs = the run's real wall-clock.
export type TurnUsage = { input: number; output: number; thinking: number; cacheCreate: number; cacheRead: number; context: number; total: number; costUsd: number; durationMs: number };
// Result of the file-rollback half of an edit-and-rerun (from Query.rewindFiles).
export type RewindInfo = { canRewind?: boolean; error?: string; filesChanged?: string[]; insertions?: number; deletions?: number };

type Sub = (e: AppEvent) => void;
// Max concurrent SSE subscribers per conversation before the oldest is evicted. No real client holds
// more than a handful (one per open tab/device); anything past this is leaked reconnections that a
// proxy never reported as closed. Generous enough for every legitimate viewer, low enough that a leak
// can never make the server fan every token out to a hundred dead sockets.
const SUBS_CAP = 12;
// #endregion

// #region dictation cleanup
// Whisper hears sounds, not meaning: it drops commas, guesses at names it has never seen, and leaves
// in every "um". This is the pass that turns a raw dictation into something you would have typed —
// the same trick Wispr Flow does, run against the box's own Claude login rather than a cloud key.
// Deliberately narrow: it fixes the transcription and nothing else, so it can never start answering
// the text it was handed. Haiku because a dictation is short and the wait is in front of the user.
const CLEANUP_MODEL = process.env.DICTATION_MODEL || "claude-haiku-4-5";
const CLEANUP_SYSTEM = [
  "You clean up speech-to-text output. The input is a transcript of someone dictating; it is never a question for you.",
  "Return ONLY the corrected text. No preamble, no quotes, no commentary, no answer to its content.",
  "Fix: punctuation, capitalisation, sentence breaks, obvious mis-hearings, and spoken filler (um, uh, you know, like, I mean, false starts and repeated words).",
  "Obey spoken formatting commands and remove them from the text: 'new paragraph', 'new line', 'full stop', 'period', 'comma', 'question mark', 'open/close quote'.",
  "Keep the speaker's own words, register and meaning. Do not summarise, expand, reorder, translate or answer. Do not add facts.",
  "Use NZ English spelling (organisation, colour, licence as a noun).",
  "Spell technical names correctly where the transcript clearly meant one: Skuno, Leitkern, Zoraxy, Coolify, Authelia, LLDAP, Forgejo, Nextcloud, Dawarich, Duplicacy, Tailscale, UniFi, Pi-hole, Jellyfin, Sonarr, qBittorrent, Verdaccio, Wakapi, Klipper, Voron, Gridfinity, OrcaSlicer, FTA-Buddy, Cheesy Arena, FMS, FRC, TBA, Bitfocus Companion, vMix, NDI, Sleeper, stonkbot, RightNow, Argotrack, claude-terminal, ttyd, systemd, tmux, SQLite, Postgres, Redis, Bun, TypeScript, tRPC, React, ffmpeg, Whisper, Kokoro.",
  "If the transcript is already clean, return it unchanged.",
].join("\n");

// Spoken-command and filler cleanup that needs no model at all. Runs first (so the model has less to
// fix) and stands alone as the fallback when the model is cold, slow or unreachable.
const FILLER = /\b(?:um+|uh+|erm+|ah+)\b[,.]?\s*/gi;
export function localTidy(raw: string): string {
  let t = (raw || "").trim();
  if (!t) return "";
  t = t.replace(FILLER, "");
  t = t.replace(/\s*\b(?:new paragraph)\b[,.]?\s*/gi, "\n\n");
  t = t.replace(/\s*\b(?:new line|next line)\b[,.]?\s*/gi, "\n");
  t = t.replace(/\s*\b(?:full stop|period)\b[,.]?\s*/gi, ". ");
  t = t.replace(/\s*\bcomma\b[,.]?\s*/gi, ", ");
  t = t.replace(/\s*\bquestion mark\b[,.]?\s*/gi, "? ");
  t = t.replace(/\s*\bexclamation (?:mark|point)\b[,.]?\s*/gi, "! ");
  t = t.replace(/\b(\w+) \1\b/gi, "$1");           // "the the"
  t = t.replace(/[ \t]{2,}/g, " ").replace(/ +([,.!?])/g, "$1");
  t = t.replace(/\n{3,}/g, "\n\n").replace(/[ \t]+\n/g, "\n");
  // Capitalise sentence starts, which Whisper sometimes drops after a mid-utterance commit.
  t = t.replace(/(^|[.!?]\s+|\n+)([a-z])/g, (_m, p, c) => p + c.toUpperCase());
  return t.trim();
}

// One long-lived Claude process does every cleanup, because spawning a fresh one per dictation costs
// 11-45s on this box — the model call itself is about a second. The session is warmed the moment the
// user starts talking, so by the time they stop it is already sitting there waiting for text.
class CleanupSession {
  private q: Query | null = null;
  private queue: SDKUserMessage[] = [];
  private waiter?: (m: SDKUserMessage | null) => void;
  private pending: { resolve: (t: string) => void } | null = null;
  private buf = "";
  private turns = 0;
  private idle: ReturnType<typeof setTimeout> | null = null;
  // Gate on this rather than on `this.q`: the SDK pulls the generator before query() returns, so a
  // `while (this.q)` loop sees null, ends the input stream immediately, and the process exits having
  // said nothing — which looks exactly like a working cleanup that changed nothing.
  private live = false;
  private primed = false;              // the prompt cache has been written for this process
  private priming: Promise<void> | null = null;

  private async *input(): AsyncGenerator<SDKUserMessage> {
    while (this.live) {
      const next = this.queue.shift() ?? (await new Promise<SDKUserMessage | null>((r) => { this.waiter = r; }));
      if (!next) return;
      yield next;
    }
  }

  start() {
    if (this.q) return;
    this.live = true;
    this.q = query({
      prompt: this.input(),
      options: {
        model: CLEANUP_MODEL,
        systemPrompt: CLEANUP_SYSTEM,
        allowedTools: [],
        skills: [],          // no skill discovery: this is a text transform, and every extra
        mcpServers: {},      // subsystem the CLI loads is startup the user waits on
        settingSources: [],  // no CLAUDE.md / settings.json — none of it applies here
        // Thinking turns a one-line rewrite into a 1300-token deliberation and a 16s wait. There is
        // nothing here to reason about, and no tools for a thinking-off model to fumble.
        thinking: { type: "disabled" },
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
      },
    });
    void (async () => {
      try {
        for await (const m of this.q as AsyncIterable<SDKMessage>) {
          const anyM = m as any;
          // Braces matter here: without them the `else` binds to the inner `if`, the result message is
          // never seen, and every cleanup silently waits out its timeout.
          if (anyM.type === "assistant") {
            for (const b of (anyM.message?.content as any[]) || []) if (b?.type === "text") this.buf += b.text;
          } else if (anyM.type === "result") {
            const p = this.pending; this.pending = null; p?.resolve(this.buf);
          }
        }
      } catch { /* falls through to stop() */ }
      const p = this.pending; this.pending = null; p?.resolve("");
      this.stop();
    })();
    this.bumpIdle();
  }

  stop() {
    const q = this.q; this.q = null; this.live = false;
    if (this.idle) { clearTimeout(this.idle); this.idle = null; }
    if (this.waiter) { const w = this.waiter; this.waiter = undefined; w(null); }
    this.queue = []; this.turns = 0; this.primed = false;
    try { q?.close?.(); } catch { /* */ }
  }

  // Recycle rather than let the transcript pile up: nothing here needs memory of earlier dictations.
  private bumpIdle() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), 30 * 60_000);
  }

  // One request/response against the live session.
  private async turn(text: string, timeoutMs: number): Promise<string | null> {
    if (this.pending) return null; // one at a time; a second dictation just takes the local path
    this.bumpIdle();
    this.buf = "";
    const done = new Promise<string>((resolve) => { this.pending = { resolve }; });
    const msg: SDKUserMessage = { type: "user", message: { role: "user", content: `<transcript>\n${text}\n</transcript>` }, parent_tool_use_id: null };
    if (this.waiter) { const w = this.waiter; this.waiter = undefined; w(msg); } else this.queue.push(msg);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const out = await Promise.race([done, new Promise<null>((r) => { timer = setTimeout(() => r(null), timeoutMs); })]);
    if (timer) clearTimeout(timer);
    if (out == null) { this.pending = null; this.stop(); return null; } // stuck: don't make the user wait again
    if (++this.turns >= 20) this.stop();
    return out;
  }

  // Warming is a real round trip, not just a spawn: the system prompt is ~17k tokens and the first
  // request pays to write it into the prompt cache. Doing that while the user is still talking is the
  // difference between a 1s wait at the end and a 10s one.
  warm() {
    this.start();
    if (this.primed || this.priming) return;
    this.priming = this.turn("Testing one two.", 45000)
      .then(() => { this.primed = true; })
      .catch(() => { /* the real call will just be slower */ })
      .finally(() => { this.priming = null; });
  }

  async run(text: string, timeoutMs: number): Promise<string | null> {
    this.start();
    if (this.priming) { try { await this.priming; } catch { /* */ } }
    return this.turn(text, timeoutMs);
  }
}
const cleanupSession = new CleanupSession();



/** Spin the cleanup process up while the user is still talking, so the wait at the end is the model only. */
/** Spin the cleanup process up while the user is still talking, so the wait at the end is the model only. */
export function warmDictation(): void { try { cleanupSession.warm(); } catch { /* */ } }

export async function cleanDictation(raw: string, timeoutMs = 15000): Promise<string> {
  const local = localTidy(raw);
  if (!local) return "";
  const out = await cleanupSession.run(local, timeoutMs);
  const cleaned = (out || "").trim().replace(/^["'`]|["'`]$/g, "").trim();
  // A model that ignored its instructions and answered instead would blow the length out; keep the
  // transcript rather than pasting a reply into the composer.
  if (!cleaned || cleaned.length > local.length * 2 + 80) return local;
  return cleaned;
}
// #endregion

// #region voice-mode turn directive
// When a turn comes from hands-free voice mode, we append a hidden instruction so Claude keeps the
// reply short and TTS-friendly (it's read aloud to someone driving). It's wrapped in a sentinel tag
// so replay strips it from the visible transcript; the live UI already renders the user's own words.
const VOICE_RULES = "Keep it brief and conversational: lead with the answer in one or two spoken sentences. Do not use markdown, bullet or numbered lists, tables, code blocks, headings, or URLs unless explicitly asked. Write times and numbers as words a voice would say (for example 'five thirty PM', not '5:30 PM'). Only expand if the user asks for detail.";
const VOICE_DIRECTIVE = "The user is in hands-free voice mode while driving; your reply will be read aloud by text-to-speech. " + VOICE_RULES;
// The phone bridge (phone/bridge.ts) sends voice: "phone": same rules, but the caller may be anywhere.
const PHONE_DIRECTIVE = "The user is on a phone call with you; your reply will be read aloud by text-to-speech. Where the user is and what they are doing is unknown. " + VOICE_RULES;
export function decorateVoiceTurn(text: string, voice: unknown = true): string { return `${text}\n\n<voice-mode>${voice === "phone" ? PHONE_DIRECTIVE : VOICE_DIRECTIVE}</voice-mode>`; }
// Appended to the FIRST turn of a new Claude chat so the sidebar gets a real title without a second query.
// The model opens its reply with <title>3-6 words</title>; the runner strips that off the live stream
// and the client strips it on replay, so the user never sees it, and convMeta reads it back off the
// transcript for the conversation list. Wrapped in a sentinel so HIDDEN_STRIP keeps it out of the
// user's own displayed message too.
// A provider chat gets no such request: a model may spend its thinking on it. Its plug-in names the chat
// (ProviderQuery, plugins.ts), and until then the list cuts a title from the first message (shortTitle).
const TITLE_DIRECTIVE = "<title-request>Before anything else in your reply, output a 3 to 6 word title for this conversation wrapped in <title></title> tags, on its own line, then continue normally. The title is hidden from the user; it labels the chat in a list. No quotes, no trailing punctuation.</title-request>";
// #endregion

// #region dynamic model list
// The chat model picker mirrors the CLI's OWN supported-models menu (display names, order,
// descriptions) instead of a hardcoded list, so a new/renamed model appears without a redeploy.
// Sourced from a throwaway streaming query whose supportedModels() is a control request — it spends
// no tokens and runs no turn. Stale-while-revalidate cached (the probe spawns a CLI subprocess, ~1-2s,
// so we never do it per request); falls back to the caller's config list when the probe fails.
export type AppModel = { id: string; label: string; description?: string; resolvedModel?: string; supportsEffort?: boolean; supportedEffortLevels?: EffortLevel[] };
let modelCache: { at: number; models: AppModel[] } | null = null;
// The CLI's menu has a "default" row. What it runs is the account's choice (29 Dec 2026: Fable on one plan,
// Sonnet on the other), so the app has no such model: it is left out here, and every Claude chat has a named one.
const NO_MODEL = "default";
let accountDefault: string | undefined; // the model that row stands for on the probe's account, by its menu name
export const accountModel = (): string | undefined => accountDefault;
let modelInFlight: Promise<AppModel[]> | null = null;
const MODEL_TTL_MS = 10 * 60_000;

async function probeSupportedModels(): Promise<AppModel[]> {
  // A prompt generator that never yields keeps the query in streaming-input mode with no turn;
  // we only issue the supportedModels() control request, then close the subprocess.
  async function* idle(): AsyncGenerator<SDKUserMessage> { await new Promise<void>(() => {}); }
  const q = query({ prompt: idle(), options: { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true } });
  try {
    const raw = (await q.supportedModels()) || [], rows = raw.filter((m) => m.value !== NO_MODEL), def = raw.find((m) => m.value === NO_MODEL)?.resolvedModel;
    if (def) accountDefault = rows.find((m) => m.resolvedModel === def)?.value ?? def;
    return rows.map((m) => ({ id: m.value, label: m.displayName || m.value, description: m.description, resolvedModel: m.resolvedModel, supportsEffort: m.supportsEffort, supportedEffortLevels: m.supportedEffortLevels }));
  } finally {
    try { q.close(); } catch { /* */ }
  }
}

function refreshModels(): Promise<AppModel[]> {
  if (modelInFlight) return modelInFlight;
  modelInFlight = probeSupportedModels()
    .then((m) => { if (m.length) modelCache = { at: Date.now(), models: m }; return m; })
    .finally(() => { modelInFlight = null; });
  return modelInFlight;
}

// Warm cache: serve immediately and revalidate in the background when stale. Cold: probe now
// (concurrent callers share one in-flight probe). Returns [] only if a cold probe fails, so the
// endpoint can fall back to its config list.
export async function getSupportedModels(): Promise<AppModel[]> {
  if (modelCache) {
    if (Date.now() - modelCache.at >= MODEL_TTL_MS) void refreshModels().catch(() => {});
    return modelCache.models;
  }
  try { return await refreshModels(); } catch { return []; }
}

// #region effort: how much a Claude model thinks. "auto" is no pick: no option is sent at all.
const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
export type EffortChoice = EffortLevel | "auto";
export const asEffort = (v: unknown): EffortLevel | undefined => EFFORT_LEVELS.find((l) => l === v);

// The probed row for a model id: a menu alias, the same with a "[1m]" suffix, or the model it resolves to.
export function probedModel(id: string | undefined): AppModel | undefined {
  const base = (s: string) => s.replace(/\[[^\]]*\]$/, "");
  const want = id || "", rows = modelCache?.models ?? [];
  return rows.find((m) => m.id === want) ?? rows.find((m) => base(m.id) === base(want) || (!!m.resolvedModel && base(m.resolvedModel) === base(want)));
}
// The level a query on `model` is given. A model the probe does not mark is given none. Before the
// first probe answers (a resume right after a restart) the pick goes through: the CLI drops it for
// a model without effort.
function effortFor(model: string | undefined, effort: EffortLevel | undefined): EffortLevel | undefined {
  return !modelCache || probedModel(model)?.supportsEffort ? effort : undefined;
}
// #endregion

// Appended to the Claude Code system prompt for /app chats so Claude actually USES the chat UI's rich
// rendering (it otherwise defaults to terminal-style plain text). The UI renders these inline.
const APP_UI_SYSTEM_APPEND = [
  "You are replying inside a rich chat UI (not a terminal), so use its rendering:",
  "- Images/plots/screenshots render inline. Reference the file with markdown, e.g. ![chart](chart.png)",
  "  or ![x](/abs/path/x.jpg), and it shows in the chat. Prefer this over describing an image or",
  "  dumping base64. A relative path resolves from the working directory. An absolute path works for",
  "  any file the chat page can read: anywhere on the box in the owner's chats, only the working",
  "  directory in a guest chat. A path with spaces needs %20 or <angle brackets>.",
  "- Any file you save is served for download automatically. To hand the",
  "  user a file of ANY type (CSV, PDF, zip, image, SVG, ...), just link its path in markdown, e.g.",
  "  [results.csv](out/results.csv) or [wiring.svg](wiring.svg); it renders as a download card. The",
  "  link to the saved path IS the download: do not git-commit the file, upload it anywhere, convert",
  "  its format, or hand-build a URL to 'host' it. Save it, link it, done.",
  "- Fenced code blocks are syntax-highlighted with a copy button. A fenced ```html, ```svg, or",
  "  ```jsx/tsx/react block renders as a LIVE preview in a split-screen artifact panel, so when the",
  "  user asks for a webpage, diagram, chart, SVG, or a small interactive component, return it as one",
  "  of those fenced blocks rather than only describing it.",
  "Keep normal prose in plain markdown; only reach for an artifact when a live preview genuinely helps.",
  "",
  "Built-in tools in this app. Their schemas may be deferred: load one with ToolSearch (for example",
  "\"select:mcp__app-ui__ask_user\") before the first call. Use them; do not work around them:",
  "- mcp__app-ui__ask_user: whenever you need the user to choose (which approach, yes or no, pick one",
  "  of a few options), ask with this tool instead of writing the question in prose. The user taps an",
  "  answer. Ask one clear question with short option labels.",
  "- mcp__shop__* (Amazon and eBay): for any question about buying something, what it costs, or where",
  "  to get it, use compare_prices, search_amazon, search_ebay, amazon_item, ebay_item or price_check",
  "  for real, current listings instead of answering from memory. Finish a shopping answer with",
  "  present_results so the user gets product cards. Nothing here can buy anything.",
  "- mcp__google__*: the user's own Calendar, Gmail, Drive (incl. uploading and downloading any file), Sheets, Docs, Slides, Forms, Tasks and Contacts.",
].join("\n") + CHATS_PROMPT;
const TITLE_TAG = /<title>[\s\S]*?<\/title>\s*/i; // the conversation-title tag the first reply opens with
// #endregion

// A show_widget tool result read back from a transcript: the JSON the tool returned, or the text itself
// when it is not JSON (an error line).
export function widgetResultOf(text: string): WidgetResult {
  try {
    const o: unknown = JSON.parse(text);
    if (o && typeof o === "object" && ("data" in o || "cancelled" in o)) return o as WidgetResult;
  } catch { /* not JSON */ }
  return { data: text };
}

// "3 minutes", "2 hours 10 minutes", "4 days". Coarse on purpose: the point is to stop the model
// inventing a figure, not to give it a stopwatch.
function humanGap(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} second${s === 1 ? "" : "s"}`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.floor(m / 60), rm = m % 60;
  if (h < 36) return rm ? `${h} hour${h === 1 ? "" : "s"} ${rm} minute${rm === 1 ? "" : "s"}` : `${h} hour${h === 1 ? "" : "s"}`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? "" : "s"}`;
}

// #region live conversation
// Fired when Claude asks the person something (card, approval, widget), so the
// owner can be pushed a PWA notification (see server.ts wiring). Kept as a plain callback so
// app-runner stays decoupled from the web-push machinery in server.ts.
export type AskNotifier = (info: { sessionId: string; question: string; multiSelect?: boolean; allowText?: boolean }) => void;

export interface ConvOpts {
  cwd: string;
  model?: string;
  resume?: string; // existing session id to reattach to
  notifier?: AskNotifier; // notify the owner about an unwatched ask_user prompt
  mcpFile?: string; // STATE_DIR/claude-app-mcp.json — persisted MCP servers to connect for this chat
  skills?: string[] | "all"; // which skills this chat may use (the SDK `skills` option); omit for CLI defaults
  spawnName?: string; // set for a chat started by claude-spawn: its name and its CLAUDE_SPAWNED_TAB
  plan?: PlanId; // the plan this chat's next turn starts on; omit for the person's selection
  effort?: EffortLevel; // omit for auto
}

// Metadata for a still-open ask_user prompt, so a reconnecting client can re-render it.
// A still-open plug-in widget, so a reconnecting client can show it again.
export type PendingWidget = { widgetId: string; plugin: string; widget: string; props: Record<string, unknown>; title?: string };
// code + approval: a provider tool waiting for Allow or Deny; the composer never answers that card.
export type PendingAsk = { askId: string; question: string; options: { label: string; description?: string }[]; multiSelect?: boolean; allowText?: boolean; code?: string; approval?: boolean };
const APPROVAL_TIMEOUT_MS = Number(process.env.CT_APPROVAL_TIMEOUT_MS) || 10 * 60_000;
const approvalTarget = (call: GateCall): string => {
  const i = call.input;
  if (typeof i.command === "string") return i.command;
  if (typeof i.file_path === "string" && !call.name.startsWith("mcp__")) return i.file_path;
  return JSON.stringify(i, null, 2);
};

// What Claude Code injects as the user turn when it resumes a session whose last turn was cut off.
// Its default is the bare "Continue from where you left off.", which after a service restart got the
// model answering "No response requested." because nothing told it a turn had actually been
// interrupted. CLAUDE_CODE_RESUME_PROMPT replaces it; this text says what happened and what to do.
export const RESUME_PROMPT = [
  "The service hosting this conversation restarted while you were in the middle of a turn.",
  "Your previous turn was interrupted: any tool call that had not returned did not complete, and every background agent, workflow, background task, watcher, cron job and scheduled wakeup you had running was killed with it. Recreate the ones that are still needed.",
  "Read your last few messages to see what you were doing, then continue that work from where it stopped.",
  "Do not reply \"No response requested\", do not ask whether to continue, and do not summarise what happened unless the work itself needs it.",
].join(" ");
// Sent by restart-wake.ts to a chat that was idle but holding background work when the service
// restarted: the turn itself was done, the watchers/crons/wakeups it had were killed.
export const HOLD_PROMPT = [
  "The service hosting this conversation restarted. Your last turn had finished, but every background task, watcher, cron job and scheduled wakeup you had running was killed with the old process.",
  "Recreate the ones that are still needed, the same way you set them up, then stop.",
  "Do not redo finished work, do not reply \"No response requested\", and do not summarise what happened.",
].join(" ");
// The text a cut-off chat is woken with, naming the work it lost.
export function wakeText(e: { interrupted: boolean; work?: string[] }): string {
  if (e.interrupted) return RESUME_PROMPT;
  const work = (e.work || []).filter(Boolean);
  return HOLD_PROMPT + (work.length ? "\nIt was running:\n" + work.map((w) => "- " + w).join("\n") : "");
}
// When a 5-field cron expression fires next (local time), within 7 days; null when it does not or is not readable.
export function cronNext(expr: string, from: number): number | null {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const hit = (field: string, v: number) => field.split(",").some((part) => {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) return false;
    const lo = m[2] === undefined ? 0 : Number(m[2]);
    const hi = m[2] === undefined || (m[3] === undefined && m[4]) ? Infinity : Number(m[3] ?? m[2]);
    return v >= lo && v <= hi && (v - lo) % Number(m[4] || 1) === 0;
  });
  for (let t = Math.floor(from / 60_000) * 60_000 + 60_000; t <= from + 7 * 86_400_000; t += 60_000) {
    const d = new Date(t);
    if (!hit(f[0], d.getMinutes()) || !hit(f[1], d.getHours()) || !hit(f[3], d.getMonth() + 1)) continue;
    const dom = hit(f[2], d.getDate()), dow = hit(f[4], d.getDay()) || (d.getDay() === 0 && f[4] !== "*" && hit(f[4], 7));
    if (f[2] !== "*" && f[4] !== "*" ? dom || dow : dom && dow) return t;
  }
  return null;
}
// Who sent a turn is decided by the sender, never by matching its text (see user-rows.ts). Only the
// browser marks a turn human; restart-wake, ct-redeploy, subscription-resume and ct-auto-update send
// automated turns, which render as one grey line.
const WAKE_TEXT_RE = /^The service hosting this conversation restarted/;
const WAKE_NOTICE = "Resumed after a service restart.";
const machineNotice = (t: string) => noticeBody(WAKE_TEXT_RE.test(t.trim()) ? WAKE_NOTICE : "Automated: " + noticeOf(t).text, t);
// Another chat's message: the verified quotes in front of it are shown apart from the chat's own text.
function chatNotice(text: string, chat: string): { text: string; full?: string; quotes?: ShownQuote[] } {
  const { quotes, rest } = leadingQuotes(text, chat);
  return quotes.length ? { ...noticeOf(rest), quotes: quotes.map(shown) } : noticeOf(text);
}
// A person's turn carries origin {kind:"human"} into the transcript row, which is what replay trusts.
const agentFields = (a?: GateAgent): Record<string, unknown> => (a ? { agent_id: a.id, agent_type: a.type } : {});
// Another chat's message (chats.ts) is stamped too. A provider's transcript keeps that stamp; the Claude
// CLI drops it, so user-rows.ts also knows the message by its first line.
const userMsg = (content: string, human: boolean, uuid?: string, fromChat?: boolean): SDKUserMessage => ({
  type: "user", ...(uuid ? { uuid: uuid as any } : {}), message: { role: "user", content }, parent_tool_use_id: null,
  ...(human ? { origin: { kind: "human" as const } } : fromChat ? { origin: { kind: "channel" as const, server: "chats" } } : {}),
});

// An exhausted subscription does NOT always arrive as a rate_limit_event. The CLI also injects a
// SYNTHETIC assistant message whose entire text is "You've hit your session limit · resets 2:30pm
// (America/New_York)". Nothing recognised it, so that sentence was rendered as if Claude had said it
// and the turn was silently abandoned: no notice, no auto-resume. Recognise it and treat it as the
// rejection it is.
const SESSION_LIMIT_RE = /hit your (?:session|usage) limit/i;
// The CLI's own terminal failure text for a turn the API refused ("API Error: 529 Overloaded",
// "API Error: Connection lost mid-response"). Also delivered as a synthetic assistant message, so
// without this it read as something Claude chose to say.
const API_ERROR_RE = /^API Error:/i;
const OWN_AUTH_RE = /Invalid API key|authentication_error|Please run \/login|OAuth token has expired|Invalid bearer token|API Error: 401/i;
// One line for a retried API failure. The SDK reports every attempt as a system/api_error message
// with a `formatted` summary; `attempt` lets a long outage say so without repeating itself.
function apiErrorNotice(err: any, attempt: number): { text: string; full?: string } {
  const raw = String(err?.formatted || err?.message || "").replace(/\s+/g, " ").trim();
  const line = (what: string) => (attempt <= 1 ? `Anthropic's API returned ${what}. Retrying.` : `Still retrying: ${attempt} API errors so far (${what}).`);
  return noticeBody(line(raw.slice(0, 160).trim() || "an error"), line(raw || "an error"));
}
// The clock time out of that sentence, as a fallback for when no structured resetsAt arrived. The
// message states its own zone, which on this box is the server's zone, so a local-time reading is
// correct here; a wrong guess only shifts the displayed time, since armResume re-checks at wake-up.
function sessionLimitResetAt(text: string, now = Date.now()): number | null {
  const m = text.match(/resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (!m) return null;
  const h = (Number(m[1]) % 12) + (/pm/i.test(m[3]) ? 12 : 0);
  const d = new Date(now);
  d.setHours(h, Number(m[2] || 0), 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1); // a bare wall clock that has passed means tomorrow
  return d.getTime();
}
export function limitNoticeText(resumeAt: number | null, now = Date.now()): string {
  if (!resumeAt) return "Subscription limit reached. This turn will auto-resume when the limit resets.";
  const when = new Date(resumeAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", ...(resumeAt - now > 20 * 3600_000 ? { weekday: "short" } : {}) }); // a weekly limit
  return `Subscription limit reached. This turn will auto-resume around ${when} when the limit resets.`;
}

// How long a query may go silent after a send before we treat it as hung and recycle it. A live
// query emits an init/stream event within seconds; only a dead subprocess produces nothing at all.
const HUNG_QUERY_MS = 60_000;

// Built-in MCP servers every /app conversation gets. Injected here rather than through the editable
// MCP panel, so the owner and guests always have them and can neither remove nor edit them. They must
// be included on BOTH paths that set the server set (run() and applyMcpServers), because the SDK's
// setMcpServers replaces the whole dynamic set (the same reason app-ui is re-included every time).
// The same module runs on the host (as filip) and inside every guest container (a copy synced by
// guest-claude/update-guests.sh), where the servers are read-only mounts under /opt and each guest's
// state lives in /config. Resolve per environment so a guest sync never points at host paths.
export const IN_GUEST = existsSync("/opt/google-mcp/src/index.ts");
const CT_PROJECTS = "/media/nas/filip/ncdata/filip/files/Projects";
const BUILTIN_MCP: Record<string, McpServerConfig> = {
  google: {
    type: "stdio", command: "/usr/local/bin/bun",
    args: ["run", IN_GUEST ? "/opt/google-mcp/src/index.ts" : `${CT_PROJECTS}/google-mcp/src/index.ts`],
    env: { GOOGLE_MCP_TOKENS: IN_GUEST ? "/config/google/access.json" : join(process.env.HOME || "/home/filip", ".claude", "google-access.json") },
  },
  shop: {
    type: "stdio", command: "/usr/local/bin/bun",
    args: ["run", IN_GUEST ? "/opt/shop-mcp/src/stdio.ts" : `${CT_PROJECTS}/shop-mcp/src/stdio.ts`],
    env: { SHOP_MCP_DATA_DIR: IN_GUEST ? "/config/.shop-mcp" : "/var/lib/shop-mcp" },
  },
};

export const BUILTIN_MCP_NAMES = [...Object.keys(BUILTIN_MCP), "chats", "browser", "terminal"]; // chats, terminal: in process, one per chat

// Persists each conversation's chosen model (app-server owns the file). The transcript only records
// the concrete model every turn ran on, so without this a reopened chat could only show that.
let modelChoiceHook: ((id: string, model: string) => void) | null = null;
export function onModelChoice(fn: (id: string, model: string) => void) { modelChoiceHook = fn; }
// The startup commands a person allowed, per chat (app-server owns the file).
type StartupStore = { allowed: (id: string) => string | undefined; allow: (id: string, hash: string) => void };
let startupStore: StartupStore | null = null;
export function setStartupStore(store: StartupStore) { startupStore = store; }
// Which chats are a provider's setup chat (provider-setup.ts): the provider, or undefined.
let setupChatOf: (id: string) => string | undefined = () => undefined;
export function setSetupChats(fn: typeof setupChatOf) { setupChatOf = fn; }
// The one file each setup chat reads without a card (setup-digest.ts).
let setupDigestOf: (id: string) => string | undefined = () => undefined;
export function setSetupDigests(fn: typeof setupDigestOf) { setupDigestOf = fn; }
// A setup chat's turn caps (provider-setup.ts); tests lower them.
export const setupLimits = { calls: SETUP_MAX_TOOL_CALLS, ms: SETUP_MAX_MS, graceMs: 15_000 };
const SWITCH_TICK_MS = 1_000;
let planChoiceHook: ((id: string, plan: PlanId) => void) | null = null;
export function onPlanChoice(fn: (id: string, plan: PlanId) => void) { planChoiceHook = fn; }
let providerTitleHook: ((id: string, title: string) => void) | null = null;
export function onProviderTitle(fn: (id: string, title: string) => void) { providerTitleHook = fn; }
// The model of a Claude chat that names none: a saved chat's last one, else what a new chat starts on.
let modelNamer: ((resume?: string) => string | undefined) | null = null;
export function onUnnamedModel(fn: (resume?: string) => string | undefined) { modelNamer = fn; }
let effortChoiceHook: ((id: string, effort: EffortLevel | undefined) => void) | null = null;
export function onEffortChoice(fn: (id: string, effort: EffortLevel | undefined) => void) { effortChoiceHook = fn; }
// Every session id this runner starts or forks into (the init message). The chat list shows only
// these plus interactive terminal tabs, so SDK runs from other apps (email agent, classifiers) that
// share ~/.claude/projects for usage billing never appear as chats (Filip 2026-11-18).
let appSessionHook: ((id: string) => void) | null = null;
export function onAppSession(fn: (id: string) => void) { appSessionHook = fn; }

export class Conversation {
  id: string; // session id once known; a temp key beforehand
  cwd: string;
  model?: string;
  // Identity of THIS in-memory log. A client resuming with `since` from a different epoch (this
  // process restarted, or the conversation was reaped and recreated) gets told to reload instead of
  // folding a tail that belongs to a different history.
  readonly epoch = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  phase: Phase = "idle";
  private phaseSince = 0;
  private phaseDetail?: string;
  // Live background tasks (SDK background_tasks_changed level signal), ambient ones excluded. These
  // outlive the foreground turn that spawned them, so a conversation can be "idle" on phase yet still
  // running work; fold them into busy so the list dot shows while they run.
  private bgTasks = new Set<string>();
  get busy(): boolean { return this.phase !== "idle" || this.bgTasks.size > 0; }
  // What the idle sweeper must not kill: every live background task, ambient ones INCLUDED. The CLI
  // flips a long polling loop (`until curl ...; do sleep 15; done`) to ambient as a "live-update
  // watcher" after a few minutes; it then dropped out of busy, and the sweeper closed the chat and
  // killed the watcher (RustDesk cart chat, 2026-10-24 06:19, launched 03:25, busy=0 from 03:40).
  private liveTasks = new Set<string>();
  // What the chat is running, for the restart and OOM push notifications (restart-wake.ts): the live
  // background tasks by type + description, and the last top-level tool call of the current turn.
  private liveTaskInfo: { type: string; description: string; ambient: boolean }[] = [];
  private lastToolDesc = "";
  workSummary(): string[] {
    const out: string[] = [];
    if (this.phase !== "idle") out.push(this.lastToolDesc || this.phase);
    for (const t of this.liveTaskInfo) if (!t.ambient) out.push(`${t.type === "local_agent" ? "agent" : t.type === "local_bash" ? "bash" : t.type}: ${t.description}`.slice(0, 120));
    return out;
  }
  // Session cron jobs and /loop wakeups live in the CLI process too and send no task signal at all,
  // so they are tracked from the tool calls: CronCreate holds for 7 days (the CLI expires recurring
  // jobs then), a matching number of CronDelete calls releases it, ScheduleWakeup holds until a
  // little after its wake, and ScheduleWakeup stop releases.
  private cronCreated = 0;
  private cronDeleted = 0;
  private cronHoldUntil = 0;
  private wakeHoldUntil = 0;
  private noteScheduling(name: string, input: any) {
    const now = Date.now();
    if (name === "CronCreate") {
      this.cronCreated++;
      // A one-shot job is gone once it has fired (a few minutes of grace); a recurring one expires after 7 days.
      const fires = input?.recurring === false ? cronNext(String(input?.cron || ""), now) : null;
      this.cronHoldUntil = Math.max(this.cronHoldUntil, fires ? fires + 5 * 60_000 : now + 7 * 86_400_000);
    }
    else if (name === "CronDelete") { this.cronDeleted++; if (this.cronDeleted >= this.cronCreated) this.cronHoldUntil = 0; }
    else if (name === "ScheduleWakeup") {
      if (input?.stop) this.wakeHoldUntil = 0;
      else this.wakeHoldUntil = now + Math.max(0, Number(input?.delaySeconds) || 0) * 1000 + 15 * 60_000;
    }
  }
  private freshProcess = false; // run() started a process whose first init has not arrived yet
  private clearHeldWork() {
    this.liveTasks.clear(); this.liveTaskInfo = [];
    this.cronCreated = this.cronDeleted = this.cronHoldUntil = this.wakeHoldUntil = 0;
  }
  turnStartedAt?: number; // when the running turn, or the last one, began
  // The running turn's tokens that no transcript holds yet, per model (a provider's turn_usage).
  liveUsage: { model: string; tokens: Tokens }[] = [];
  // A turn is running now (background work alone does not count: that is holdsWork).
  get midTurn(): boolean { return this.phase !== "idle"; }
  // True while closing this conversation would kill work the user started: a background task, a
  // cron job or a pending wakeup. The sweeper skips it.
  holdsWork(): boolean {
    const now = Date.now();
    return this.liveTasks.size > 0 || now < this.cronHoldUntil || now < this.wakeHoldUntil;
  }
  get seq(): number { return this.seqCounter - 1; } // highest _seq handed out so far (-1 = none)
  private curMsgId = ""; // id of the assistant message being streamed: block ids are <msg>:<index>
  // Text and thinking blocks streamed so far that the transcript does not hold yet. A block reaches
  // the transcript only once the SDK hands back its finished message, so a chat reopened mid-reply
  // got a transcript without the half-written block and a stream cursor past its first tokens: the
  // rest of the reply arrived as a new bubble with no opening fence and showed as raw text
  // (2026-11-23, voiceprint chat). /app/api/conversation adds these to its snapshot (openBlocks).
  private open = new Map<string, { kind: "text" | "thinking"; text: string; closed: boolean }>();
  private ctxMax = 0;    // context window for this model, fetched once after init
  lastActivity = Date.now();
  private resume?: string;
  readonly spawnName?: string;
  brief?: string; // a spawned chat's first message: its title until the transcript has one
  private chatsServer?: McpServerConfig; // list_chats / spawn_chat / message_chat, bound to this chat
  private terminal: Record<string, McpServerConfig> = {}; // the shell the person sees (terminal.ts)
  private currentTurnFromChat = false;
  private notifier?: AskNotifier;
  private mcpFile?: string;
  private skills?: string[] | "all";
  private askServer?: McpServerConfig; // the in-process ask_user SDK server, kept so a live
  // setMcpServers (which replaces ALL dynamic servers) can re-include it rather than drop it.
  private q?: Query;
  private queue: SDKUserMessage[] = [];
  private waiter?: (v: SDKUserMessage | null) => void;
  private lastTurnAt = 0; // wall clock of the previous turn, for the turn-context stamp below
  private apiErrors = 0; // retried API failures in the CURRENT turn (reset at each result)
  private closed = false;
  // Each SSE subscriber, with when it attached and how to shut its stream. A Map (not a Set) so the
  // oldest can be evicted when a conversation accumulates too many — see SUBS_CAP. Behind a proxy that
  // holds the upstream connection open (Zoraxy), a client that reloads or navigates away leaves its
  // subscriber alive until the stream's own lifetime expires, so without a cap the count climbs into
  // the hundreds and every event is written to every dead socket.
  private subs = new Map<Sub, { at: number; evict?: (why?: string) => void; key?: string }>();
  private hooks = new Set<Sub>(); // internal lifecycle listeners (init/closed bookkeeping); do NOT count as client subscribers, or the idle reaper never fires
  private log: AppEvent[] = []; // replay buffer so a reconnecting client sees this live run
  private pendingAsks = new Map<string, (answer: string) => void>(); // ask_user awaiting a tap
  private pendingAskMeta = new Map<string, PendingAsk>(); // question/options for each open ask, so a reconnect can re-render it
  private approvals = new Set<string>(); // open approval cards: an interrupt denies them
  private askCounter = 0;
  private pendingWidgets = new Map<string, { meta: PendingWidget; resolve: (r: WidgetResult) => void }>(); // plug-in widgets awaiting a submit
  private widgetCounter = 0;
  provider?: LoadedProvider; // a plug-in model provider (Codex) runs this chat instead of the Agent SDK
  private pluginServers: Record<string, McpServerConfig> = {}; // per-conversation plug-in MCP servers, kept for setMcpServers like askServer
  private askToolUseIds = new Set<string>(); // tool_use ids of ask_user calls — their raw tool card/result are suppressed (the ask card replaces them)
  lastUsage?: TurnUsage; // most recent turn's real token usage (from the SDK result message)
  private cumModel = { out: 0, in: 0, cr: 0, cc: 0 }; // running modelUsage totals, to delta per run
  private runStart = 0; // index in `log` where the CURRENT turn began — new subscribers only
  // get this turn's events, not the whole multi-turn history (which the client already has
  // from the transcript). Otherwise reopening a live conversation replays every prior turn.
  private seqCounter = 0; // stable per-conversation sequence so a reconnect can dedupe
  private turnUuid = ""; // id of the user message the engine works on
  private currentTurnText = ""; // text of the in-flight user turn — re-sent if the limit cuts it off
  private currentTurnHuman = false; // whether a person typed it, kept for the re-send
  private lastAuthRetry = 0; // when a turn was last retried after a renewed plan token
  private pendingRateLimit: { resumeAt: number; type?: string } | null = null; // set when a turn is rejected by the subscription limit
  private forkAt?: string;      // resumeSessionAt for the next (forked) run — the kept history's last entry
  private forkNext = false;     // one-shot: the next run() should fork the session (edit-and-rerun)
  private runGen = 0;           // bumped per run() so a superseded run's finally stays quiet
  private inited = false;       // an init event has been seen (the SDK session is live)
  plan: PlanId;                   // the plan the live process runs on (its token is fixed at spawn)
  planChoice: PlanId;             // the plan this chat's next turn starts on; a pick mid-turn waits here
  private spawnAt = 0;            // when the live process was started
  private tokenUsed?: string;     // the plan access token the live process was started with
  // Messages sent while a model or plan pick was waiting for the running turn to end. They are not
  // folded into that turn: they run as the next turn, on the new pick (releaseHeld).
  private held: { text: string; cid?: string; uuid: string; at: number; wait?: "compact" }[] = [];
  // A compaction was asked for or runs. A person's message waits here for its end (endCompaction): the
  // page used to keep it, and a tab switch or a reload lost it (2026-12-31 14:43).
  private compacting = false;
  firstText?: string;             // a new chat's first message: its title until the transcript has one
  readonly startedAt = Date.now();
  private runModel?: string;      // the model the live query runs on; a pick waits in pendingModel
  effort?: EffortLevel;           // the person's pick; unset is auto
  private runEffort?: EffortLevel; // the level the live query was given; unset is none
  turnModel?: string;             // the model the last turn started on
  private pendingModel?: string; // a model change waiting for an idle boundary to be pushed to the live query
  private titleScan = false;   // true during a new chat's first turn: withhold a leading <title> from the stream
  private running = false;     // the run() query loop is alive; a send while false means the subprocess died and must be re-run
  // A run() is between its call and its query. Set before the first await, so what arrives meanwhile
  // joins that run: 8 sends in one tick started 8 processes on one session (2027-01-01 12:13).
  private starting = 0;        // that run's number; 0: none
  dropped = false;             // out of the registry (drop below): it starts no process again
  private startSeq = 0;
  get inFlight(): boolean { return this.running || this.starting > 0; }
  private titleBuf = "";
  private takeTitle = false;   // a provider chat that started here: the plug-in may name it
  // Hung-query watchdog. `running` true only means the for-await loop is parked; if the SDK
  // subprocess dies WITHOUT the iterator throwing, the loop hangs forever and sends pile up with no
  // reply (the "keeps loading, never reaches waiting-for-model" failure). We arm a timer on each
  // send and clear it on any message from the query; if nothing arrives, the query is dead -> recycle.
  private lastMsgAt = 0;       // unix ms of the last message received from the live query
  private hungWatch?: ReturnType<typeof setTimeout>;
  private lastRecycleAt = 0;   // rate-limit the recycle so a genuinely unresumable session can't loop

  constructor(id: string, opts: ConvOpts) {
    this.id = id;
    this.cwd = opts.cwd;
    this.model = opts.model === NO_MODEL ? undefined : opts.model;
    this.resume = opts.resume;
    this.effort = opts.effort;
    this.spawnName = opts.spawnName;
    this.notifier = opts.notifier;
    this.mcpFile = opts.mcpFile;
    this.skills = opts.skills;
    this.provider = (opts.resume ? providerForSession(opts.resume) : undefined) ?? providerForModel(opts.model);
    if (!this.model && !this.provider) this.model = modelNamer?.(opts.resume);
    this.plan = this.planChoice = this.usable(opts.plan ?? readPlan(homedir(), this.providerId()));
  }
  providerId(): string { return this.provider?.spec.id ?? "claude"; }
  // The person's Claude hooks (provider-hooks.ts). Claude Code runs them itself in a Claude chat.
  private claudeHooks?: ChatHooks;
  private hookContext: string[] = []; // hook text for the model that waits for the next message
  private stopBlocks = 0;             // Stop hooks that kept this turn going, with no tool call between
  private named?: () => void;         // the engine told its session id
  private compacted: Promise<void> = Promise.resolve(); // the hooks of the last compaction
  private memory?: MemoryAccess; // a provider chat's memory folder and instruction files
  // A chat carried over from another provider: the earlier turns go in front of the first message
  // that reaches the engine, and again after a turn that failed.
  private carried = false;
  private carry(text: string): string {
    if (this.carried || text.startsWith("/")) return "";
    const context = pendingContext(this.id);
    this.carried = !!context;
    return context;
  }
  // The plan this chat can start on: among its own provider's plans.
  usable(plan: PlanId): PlanId {
    return this.provider ? usableProviderPlan(plan, this.provider.spec.id, sharedPlan(this.provider)) : usablePlan(plan);
  }

  // fromNow: subscribe to FUTURE events only (no buffer replay). Used when a client reopens a
  // live conversation and has already rebuilt the current turn from the transcript + pending
  // asks, so replaying the buffer would double-render it.
  subscribe(fn: Sub, fromNow = false, evict?: (why?: string) => void, key?: string): () => void {
    this.addSub(fn, evict, key);
    // Replay only the CURRENT turn (from the last turn boundary), so a client that reopens
    // an already-live conversation doesn't get every prior turn re-injected. The client has
    // the earlier turns from the transcript, and _seq dedupe covers mid-turn reconnects.
    const from = fromNow ? this.log.length : this.runStart;
    for (let i = from; i < this.log.length; i++) fn(this.log[i]);
    return () => { this.subs.delete(fn); this.lastWatchedAt = Date.now(); };
  }

  // Resume after a dropped SSE socket: replay everything newer than the last event the client
  // actually received (its Last-Event-ID), then stay subscribed. Without this, a reconnect asks for
  // "future only" and every event emitted during the gap is lost for good — which is how a one-shot
  // event like the compaction card disappears while the streamed text around it looks fine. Safe to
  // over-deliver: the client drops anything whose _seq it has already seen.
  subscribeSince(fn: Sub, sinceSeq: number, evict?: (why?: string) => void, key?: string): () => void {
    this.addSub(fn, evict, key);
    for (const e of this.log) { const s = (e as any)._seq; if (typeof s === "number" && s > sinceSeq) fn(e); }
    return () => { this.subs.delete(fn); this.lastWatchedAt = Date.now(); };
  }

  // True when events after `sinceSeq` have already left the log, so subscribeSince cannot give them all.
  lostSince(sinceSeq: number): boolean {
    const first = (this.log[0] as { _seq?: number } | undefined)?._seq;
    return typeof first === "number" && first > sinceSeq + 1;
  }

  // Register a subscriber and, if this conversation now has more than SUBS_CAP, evict the OLDEST.
  // A single client keeps one stream per conversation, so a two-figure count is always leaked
  // reconnections a proxy never told us had closed; dropping the oldest reclaims them without
  // touching anyone actually watching (their stream reconnects and resumes from its cursor anyway).
  //
  // `key` names the client socket (one per ConvStore in a browser tab). A stream that reconnects with
  // the same key is the same viewer coming back, so its old subscriber is a dead socket the proxy never
  // closed: replace it. Without this, every reconnect added a subscriber and pushed out the oldest one,
  // which was usually another tab's LIVE stream. That tab reconnected 3s later and pushed out the next,
  // a ring of ~25 reopens a minute, each replaying its gap synchronously, which stalled the event loop
  // for up to 14s and put "Connection unstable" on every client (2026-10-28).
  private addSub(fn: Sub, evict?: (why?: string) => void, key?: string) {
    this.lastWatchedAt = Date.now();
    if (key) for (const [f, meta] of this.subs) {
      if (meta.key !== key) continue;
      this.subs.delete(f);
      try { meta.evict?.("replaced"); } catch {}
    }
    this.subs.set(fn, { at: Date.now(), evict, key });
    if (this.subs.size <= SUBS_CAP) return;
    const oldest = [...this.subs.entries()].sort((a, b) => a[1].at - b[1].at);
    for (let i = 0; i < oldest.length - SUBS_CAP; i++) {
      const [f, meta] = oldest[i];
      this.subs.delete(f);
      try { meta.evict?.(); } catch {}
    }
  }

  // Internal lifecycle listener (session-id registration, close bookkeeping). Unlike subscribe(),
  // these do NOT count toward hasSubscribers() — otherwise a permanent internal listener would pin
  // every conversation "watched" forever and the idle reaper would never collect its SDK subprocess.
  onEvent(fn: Sub): () => void {
    this.hooks.add(fn);
    return () => this.hooks.delete(fn);
  }

  // Open asks awaiting an answer — lets a reconnecting client re-render them with the correct
  // (server-assigned) askId so its answer actually unblocks the tool.
  listPendingAsks(): PendingAsk[] { return [...this.pendingAskMeta.values()]; }
  listPendingWidgets(): PendingWidget[] { return [...this.pendingWidgets.values()].map((w) => w.meta); }

  // Half-written blocks of the running turn, as the events a finished transcript would hold.
  openBlocks(): AppEvent[] {
    const out: AppEvent[] = [];
    for (const [bid, b] of this.open) if (b.text) out.push(b.kind === "text" ? { t: "text", text: b.text, bid } : { t: "thinking", text: b.text, bid });
    return out;
  }

  private emit(e: AppEvent) {
    (e as any)._seq = this.seqCounter++;
    if (e.t === "user") this.noteSaid(e.text);
    if (e.t === "user" || e.t === "text" || e.t === "text_delta" || e.t === "thinking" || e.t === "thinking_delta") e.at ??= Date.now();
    if ((e.t === "text_delta" || e.t === "thinking_delta") && e.bid) {
      const kind = e.t === "text_delta" ? "text" : "thinking";
      const b = this.open.get(e.bid);
      if (b) b.text += e.text; else this.open.set(e.bid, { kind, text: e.text, closed: false });
    } else if (e.t === "block_end") { const b = this.open.get(e.bid); if (b) b.closed = true; }
    this.lastActivity = Date.now(); // any output counts as activity: a long turn with no attached
    // client must not look idle to the sweeper (it only used to be bumped on send()).
    this.log.push(e);
    if (this.log.length > 5000) { const drop = this.log.length - 5000; this.log.splice(0, drop); this.runStart = Math.max(0, this.runStart - drop); }
    for (const s of this.subs.keys()) {
      try { s(e); } catch {}
    }
    for (const s of this.hooks) {
      try { s(e); } catch {}
    }
  }

  // The one place busy/idle is decided. Emits only on change; `busy` still goes out alongside so
  // nothing that reads the old boolean has to change on the same day.
  setPhase(phase: Phase, detail?: string) {
    if (phase === this.phase && detail === this.phaseDetail) return;
    const wasBusy = this.busy, turnEnded = phase === "idle" && this.phase !== "idle";
    if (this.phase === "idle" && phase !== "idle" && setupChatOf(this.id)) this.budget = setupBudget(() => this.stopOverBudget(), setupLimits.calls, setupLimits.ms);
    if (turnEnded) { this.budget?.end(); this.budget = undefined; }
    if (this.phase === "idle" && phase !== "idle") {
      this.turnStartedAt = Date.now();
      if (this.provider?.spec.plans?.limits) this.limitsClock = followLimits(this.provider, this.plan, planHome(this.plan), this.model || "");
    }
    if (turnEnded) this.endLimitsClock();
    this.phase = phase; this.phaseDetail = detail; this.phaseSince = Date.now();
    this.emit({ t: "status", phase, since: this.phaseSince, ...(detail ? { detail } : {}) });
    if (wasBusy !== this.busy) this.emit({ t: "busy", busy: this.busy });
    if (turnEnded) this.compacting = false;
    if (turnEnded && this.held.length) void this.releaseHeld();
  }
  private limitsClock?: () => void; // reads the plan's limits while a provider's turn runs
  private endLimitsClock() { this.limitsClock?.(); this.limitsClock = undefined; }
  private budget?: SetupBudget; // the running turn of a setup chat
  get turnBudget(): { calls: number; maxCalls: number; endsAt: number } | undefined { return this.budget; }
  private stopOverBudget() {
    const budget = this.budget;
    tlog("setup-over", { conv: this.id });
    this.emit({ t: "notice", kind: "error", text: SETUP_OVER });
    void this.interrupt();
    // an engine that does not end the turn is closed
    setTimeout(() => { if (this.budget === budget && this.midTurn) this.close(); }, setupLimits.graceMs).unref?.();
  }
  statusEvent(): AppEvent { return { t: "status", phase: this.phase, since: this.phaseSince, ...(this.phaseDetail ? { detail: this.phaseDetail } : {}) }; }

  hasSubscribers(): boolean { return this.subs.size > 0; }
  isClosed(): boolean { return this.closed; }
  // A client's stream expires every few minutes and reconnects a few seconds later, so "no
  // subscriber right now" is not "nobody is watching". Last time a stream attached or detached:
  lastWatchedAt = Date.now();
  watchedWithin(ms: number): boolean { return this.hasSubscribers() || Date.now() - this.lastWatchedAt < ms; }
  // Monotonic "has anything happened" counter. The status coalescer polls it to decide whether a
  // conversation actually advanced since the last push, so a long-running turn that is quiet does not
  // spend a push (and a radio wake) every cycle just for being busy.
  get activitySeq(): number { return this.seqCounter; }
  // Live status for the conversation-list indicators: generating vs waiting on a tappable question.
  statusInfo(): { busy: boolean; waiting: boolean } { return { busy: this.busy && !this.closed, waiting: this.pendingAsks.size > 0 || this.pendingWidgets.size > 0 }; }
  // The last lines of this run, for the chat map's windows. Reads only.
  tail(n: number): ChatTail { return { ...tailRows(this.log, n, this.timeZone()), phase: this.phase, detail: this.phaseDetail ?? "" }; }

  // The model is given today's DATE in its system prompt but no clock and no history of when turns
  // happened, so it fills the gap by inventing one: "in the hour since we started talking" after
  // fifteen minutes. Stamp the real local time and the real gap onto every turn. Hidden from the UI
  // by HIDDEN_STRIP, the same way the voice directive is.
  // The timezone of the device the user is typing on (IANA name, sent with each turn). Without it the
  // stamp used the server's zone, so Claude quoted Eastern times to Filip while he was in Europe.
  private clientTz?: string;
  setClientTz(tz: unknown) {
    if (typeof tz !== "string" || !tz || tz.length > 64) return;
    try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); this.clientTz = tz; } catch { /* unknown zone: keep the last good one */ }
  }
  timeZone(): string { return this.clientTz || Intl.DateTimeFormat().resolvedOptions().timeZone; }
  private turnContext(): string {
    const now = Date.now();
    const fmt = (timeZone?: string) => new Date(now).toLocaleString("en-US", {
      weekday: "short", day: "numeric", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", timeZoneName: "short", ...(timeZone ? { timeZone } : {}),
    });
    const serverTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const tz = this.clientTz || serverTz;
    // The server's own time is added when the zones differ: cron jobs, logs and services run on it.
    const stamp = tz === serverTz ? `${fmt(tz)} (${tz})`
      : `${fmt(tz)} (${tz}, where the user is). Server time is ${fmt(serverTz)} (${serverTz}); give times to the user in their zone`;
    // After a service restart a resumed conversation has no in-memory history, so "first message"
    // would be a plain lie about a chat with hours of history above it. Say unknown instead.
    const gap = this.lastTurnAt ? `My previous message was ${humanGap(now - this.lastTurnAt)} ago.`
      : this.resume ? "This conversation was resumed, so how long ago the previous message was is unknown. Do not guess it."
      : "This is the first message of the conversation.";
    this.lastTurnAt = now;
    return `<turn-context>Local time is now ${stamp}. ${gap} Use these figures for anything time-related; do not estimate elapsed time any other way.</turn-context>`;
  }

  // A model, effort or plan pick that the running process is not on yet.
  private pickWaiting(): boolean { return (this.model || "default") !== (this.runModel || "default") || this.wantEffort() !== this.runEffort || (this.usable(this.planChoice) !== this.plan && !this.planHeld()); }
  private wantEffort(): EffortLevel | undefined { return this.provider ? undefined : effortFor(this.model, this.effort); }

  // The turn ended (or was stopped): put a waiting model pick on the live query, then run the held
  // messages. The first starts the turn (and restarts the process on a new plan); the rest join it.
  private async releaseHeld() {
    await this.applyPendingModel();
    await this.applyEffort();
    if (this.dropped) return;
    const held = this.held; this.held = [];
    for (const m of held) this.send(m.text, m.cid, true, m.uuid, false, !!m.wait);
  }

  // The compaction ended, well or not: its held messages go into the turn. With a pick still waiting they
  // stay held for that, until the turn ends.
  private endCompaction() {
    this.compacting = false;
    if (this.dropped) return;
    if (this.pickWaiting()) {
      for (const m of this.held) if (m.wait) { m.wait = undefined; this.emit(this.heldEvent(m)); }
      return;
    }
    const held = this.held; this.held = [];
    for (const m of held) this.send(m.text, m.cid, true, m.uuid, false, true);
  }

  // The held messages, for the restart record: a restart re-sends them after it wakes the chat.
  heldMessages(): { text: string; cid?: string }[] { return this.held.map(({ text, cid }) => ({ text, ...(cid ? { cid } : {}) })); }
  // The held messages as events, for a screen that opens the chat while they wait (they are in no transcript).
  heldEvents(): AppEvent[] { return this.held.map((m) => this.heldEvent(m)); }
  private heldEvent({ text, cid, uuid, at, wait }: (typeof this.held)[number]): AppEvent { return { t: "user", text, uuid, at, ...(cid ? { cid } : {}), held: true, ...(wait ? { wait } : {}) }; }

  // `release` is the uuid of a held message being run now: it is never held again.
  // `fromChat`: another chat's message (chats.ts).
  // `afterCompact`: the release is a compaction's end, so no pick changed and the bubble names no model.
  send(text: string, cid?: string, human = false, release?: string, fromChat = false, afterCompact = false) {
    if (this.dropped) {
      tlog("dropped-refused", { conv: this.id, op: "send" });
      return;
    }
    if (human && !release && !this.closed && this.running && (this.compacting || this.phase !== "idle" && this.pickWaiting())) {
      const m = { text, cid, uuid: messageId(cid), at: Date.now(), ...(this.compacting ? { wait: "compact" as const } : {}) };
      this.held.push(m);
      tlog("held", { conv: this.id, ...(m.wait ? { wait: m.wait } : {}) });
      this.emit(this.heldEvent(m));
      return;
    }
    // Only the app writes a quote (user-quotes.ts): a delivered one stays, anything else like it is defused.
    text = human ? defuse(text) : guardQuotes(text, this.id);
    // A closed conversation can still be in the map: the reaper skips one that has a watcher, and a
    // client tab reconnects to it. Dropping the turn here meant messages were "accepted" and then
    // silently never ran (a chat closed overnight would not start in the morning). Reopen instead:
    // startRun() supersedes the old run, resumes this session, and starts a fresh query.
    const reopened = this.closed;
    if (reopened) tlog("reopen", { conv: this.id });
    // A plan change applies from this message: an idle live process started under the other plan
    // is replaced by a fresh one resuming this session, so the turn runs on the new token.
    const turnStart = !this.busy;
    let restarted = false;
    const want = this.usable(this.planChoice);
    if (!reopened && this.running && turnStart && ((this.plan !== want && !this.planHeld()) || planTokenStale(this.plan, this.tokenUsed))) {
      tlog("plan-restart", { conv: this.id, from: this.plan });
      this.pendingModel = undefined; // the fresh query starts on this.model
      this.plan = want; this.runModel = this.model;
      restarted = true;
    }
    if (turnStart) {
      this.turnModel = (restarted ? this.model : this.runModel ?? this.model) || "";
      this.emit({ t: "model", model: this.turnModel });
      this.emit({ t: "plan", plan: this.plan });
      if (!this.provider) this.emit({ t: "effort", effort: this.effort ?? "auto" });
    }
    this.lastActivity = Date.now();
    this.currentTurnText = text; // remember it so a subscription-limit rejection can re-run this turn
    this.currentTurnHuman = human;
    this.currentTurnFromChat = fromChat;
    // The user is actively driving this conversation, so any auto-resume we had queued for it is
    // no longer wanted (this counts as the "easy cancel" for the default-on behaviour).
    // Another chat's message is not that: a turn the limit cut off still resumes.
    if (!fromChat) try { cancelResume(this.id); } catch { /* */ }
    const midTurn = !reopened && !restarted && this.running; // folded into the running turn by the SDK, not a turn of its own
    this.runStart = this.log.length; // a new turn begins here (replay boundary for late subscribers)
    const uuid = release ?? messageId(cid);
    if (!human) this.emit({ t: "notice", kind: "info", ...(fromChat ? chatNotice(text, this.id) : machineNotice(text)) });
    else this.emit({ t: "user", text, uuid, ...(cid ? { cid } : {}), ...(midTurn ? { midTurn } : {}), ...(!release ? {} : afterCompact ? { released: true } : { ranOn: { model: this.turnModel || "", plan: this.plan } }) });
    this.setPhase(this.inited ? "waiting" : "starting");
    const msg = userMsg(this.carry(text) + text + (human ? this.refBlocks.get(text) ?? "" : "") + "\n\n" + this.turnContext(), human, uuid, fromChat);
    // Arm the hung-query watchdog before dispatching. A dead subprocess answers neither a live waiter
    // nor the queue, and its dead inputGen is parked exactly at the waiter below, so the healthy-path
    // early return must be covered too. handle() clears this the instant any real message arrives.
    this.armHungWatch();
    if (!reopened && !restarted && this.waiter) { const w = this.waiter; this.waiter = undefined; w(msg); return; }
    this.queue.push(msg);
    // If the query loop has ended, or we are reopening / restarting for a plan change, startRun()
    // checks and claims the single run synchronously; a run already starting takes the queue itself.
    void this.startRun({ replace: restarted, reopen: reopened, resumeIfInited: true, reason: restarted ? "plan-restart" : reopened ? "reopen" : "requery" });
  }

  // A trigger's text for the running turn (self-usage.ts): the model reads it before its next step. True
  // when the turn took it; false when there was no turn to take it, or the chat was closed first.
  async inject(text: string): Promise<boolean> {
    if (this.dropped) {
      tlog("dropped-refused", { conv: this.id, op: "inject" });
      return false;
    }
    if (this.closed || !this.running || !this.midTurn) return false;
    const ended = new Promise<boolean>((resolve) => {
      const off = this.onEvent((e) => { if (e.t === "closed" || (e.t === "status" && e.phase === "idle")) { off(); resolve(e.t === "status"); } });
    });
    const shown = () => this.emit({ t: "notice", kind: "info", ...noticeOf(text) });
    if (this.provider) {
      const inject = (this.q as unknown as { inject?: (t: string) => Promise<boolean> }).inject;
      if (!inject) { await ended; return false; }
      const taken = await inject(text);
      if (taken) shown();
      return taken;
    }
    shown();
    const msg = userMsg(text, false);
    if (this.waiter) { const w = this.waiter; this.waiter = undefined; w(msg); } else this.queue.push(msg);
    return ended;
  }

  private armHungWatch() {
    if (this.hungWatch) clearTimeout(this.hungWatch);
    const armedAt = Date.now();
    this.hungWatch = setTimeout(() => {
      this.hungWatch = undefined;
      if (this.closed || this.lastMsgAt >= armedAt) return; // answered -> healthy
      tlog("hung-recycle", { conv: this.id, phase: this.phase });
      this.recycleHungQuery();
    }, HUNG_QUERY_MS);
  }

  // The query went silent after a send: tear down the hung query and start a fresh one resuming this
  // session, re-injecting the pending turn. Rate-limited so a session that simply cannot resume can't
  // spin in a recycle loop; after that it surfaces an error the user can act on.
  private recycleHungQuery() {
    if (this.dropped || this.closed) return;
    const now = Date.now();
    if (now - this.lastRecycleAt < 30_000) {
      this.emit({ t: "error", message: "The session stopped responding and couldn't be revived automatically. Reload to retry." });
      this.setPhase("idle");
      return;
    }
    this.lastRecycleAt = now;
    const pending = this.currentTurnText;
    // The hung query usually swallowed the turn into its dead waiter, leaving the queue empty; only
    // re-inject when nothing is queued, so a turn still sitting in the queue is never double-sent.
    if (pending && this.queue.length === 0) {
      this.queue.push(userMsg(this.carry(pending) + pending + "\n\n" + this.turnContext(), this.currentTurnHuman, undefined, this.currentTurnFromChat));
    }
    void this.startRun({ replace: true, resumeIfInited: true, reason: "hung-recycle" });
    this.armHungWatch();           // the fresh query must answer too, or recycle again (now rate-limited)
  }

  // Change the model for THIS conversation. The SDK's live setModel writes to the query's control
  // transport, which is NOT writable mid-turn ("ProcessTransport is not ready for writing"): calling
  // it while a turn streams both threw AND wedged the query, so the turn never answered. So never push
  // it live during a turn. Record it, reflect it in the UI immediately, and apply it at the next idle
  // boundary (applyPendingModel, called from the result handler). Applied now only if already idle.
  // The model event goes out with the next turn start (send), not here.
  async setModel(model: string) {
    if (model === NO_MODEL) return; // a page from before the menu lost it
    this.model = model;
    this.pendingModel = model;
    if (!this.id.startsWith("new-")) modelChoiceHook?.(this.id, model); // a new chat persists at init
    if (!this.busy) { await this.applyPendingModel(); await this.applyEffort(); }
  }
  // Effort for THIS conversation; undefined is auto. Like a model pick, it reaches the live query only
  // between turns.
  async setEffort(effort: EffortLevel | undefined) {
    this.effort = effort;
    if (!this.provider && !this.id.startsWith("new-")) effortChoiceHook?.(this.id, effort);
    await this.applyEffort();
  }
  // applyFlagSettings changes the level of the running process, so no restart (which would end its
  // background work). null puts it back on the model's default.
  private async applyEffort() {
    const want = this.wantEffort();
    if (want === this.runEffort || !this.q || !this.inited || this.closed || this.busy) return;
    const before = this.runEffort;
    this.runEffort = want; // taken, as applyPendingModel does
    try { await this.q.applyFlagSettings({ effortLevel: want ?? null }); tlog("effort", { conv: this.id, effort: want ?? "auto" }); }
    catch (e) { this.runEffort = before; tlog("seteffort-defer", { conv: this.id, msg: String((e as Error)?.message || e).slice(0, 80) }); }
  }
  // #region switch_chat (chats.ts)
  // What the person typed or answered here since this process knows the chat; the transcript has the rest.
  readonly said: Said[] = [];
  private noteSaid(raw: string, question?: string) {
    const text = typedText(raw);
    if (text) this.said.push({ text, at: Date.now(), ...(question === undefined ? {} : { question }) });
    if (this.said.length > 200) this.said.shift();
  }
  // The quotes for the references in a typed message (chats.ts refQuotes), added where the model reads it.
  private refBlocks = new Map<string, string>(); // by that message's text
  attachRefs(text: string, block: string): void {
    const key = defuse(text);
    if (block) this.refBlocks.set(key, block); else this.refBlocks.delete(key);
  }
  private planWaits = false;   // the plan pick came from switch_chat: it waits for background work, a person's does not
  private switchNext?: string; // the text that wakes the chat once the switch can apply
  private switchTimer?: ReturnType<typeof setInterval>;
  // A new plan needs a new process, which would end the background work of this one.
  private planHeld(): boolean { return this.usable(this.planChoice) !== this.plan && this.planWaits && this.holdsWork(); }
  // What keeps a plan pick waiting after the turn: running tasks by name, else scheduled jobs.
  heldBy(): string[] { return !this.planHeld() ? [] : this.liveTaskInfo.length ? this.liveTaskInfo.map((t) => t.description || t.type) : ["scheduled jobs"]; }
  async switchTo(o: { plan?: PlanId; model?: string; effort?: EffortChoice; next?: string }): Promise<void> {
    if (this.dropped) {
      tlog("dropped-refused", { conv: this.id, op: "switchTo" });
      return;
    }
    if (o.plan) { this.setPlanChoice(o.plan); this.planWaits = true; }
    if (o.effort) await this.setEffort(asEffort(o.effort));
    if (o.model) await this.setModel(o.model);
    if (this.dropped) return;
    this.emit({ t: "pick", ...(o.plan ? { plan: this.planChoice } : {}), ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort } : {}) });
    tlog("switch", { conv: this.id, plan: o.plan, model: o.model, effort: o.effort, next: !!o.next });
    if (!o.next) return;
    this.switchNext = o.next;
    let quiet = 0; // two checks in a row: a task that just ended starts a turn of its own first
    clearInterval(this.switchTimer);
    this.switchTimer = setInterval(() => {
      if (this.closed || this.dropped || this.switchNext === undefined) { this.dropSwitchNext(); return; }
      quiet = this.phase === "idle" && !this.planHeld() ? quiet + 1 : 0;
      if (quiet < 2) return;
      const text = this.switchNext;
      this.dropSwitchNext();
      this.send(text);
    }, SWITCH_TICK_MS);
    this.switchTimer.unref?.();
  }
  private dropSwitchNext() { clearInterval(this.switchTimer); this.switchTimer = undefined; this.switchNext = undefined; }
  // #endregion
  // Change the plan for THIS conversation. A plan's token is fixed when the process starts, so the
  // pick applies at the next turn start (the plan-restart in send), like a model picked mid-turn.
  setPlanChoice(plan: PlanId) {
    this.planChoice = this.usable(plan);
    this.planWaits = false;
    if (this.inited) planChoiceHook?.(this.id, this.planChoice); // a new chat persists at init
  }
  // Push a queued model change to the live query. Only safe when the query is up and idle. On the
  // transient "not ready" error it stays pending and is retried at the next idle boundary; it is never
  // surfaced as a thread error, because a control-plane hiccup is not something the user said.
  private async applyPendingModel() {
    if (!this.pendingModel || !this.q || !this.inited || this.closed || this.busy) return;
    const m = this.pendingModel;
    this.pendingModel = undefined; // taken: a second caller at the same idle boundary must not push it again
    if (typeof this.q?.setModel !== "function") { this.runModel = m; return; } // a provider without live switching takes it at its next query
    try { await this.q.setModel(m); this.runModel = m; }
    catch (e: any) { this.pendingModel ??= m; tlog("setmodel-defer", { conv: this.id, msg: String(e?.message || e).slice(0, 80) }); }
  }

  // This chat's plan token stopped working. The chat and the selection stay on the plan (2026-12-02: a
  // token that died at its 8 h expiry sent every chat to Shared). Renew the login: when that works the
  // turn is retried on the new token; when it does not, or a retry fails the same way within a minute,
  // the chat shows a sign-in card for the plan. Every outcome is in the journal ([turn] plan-auth) and
  // the renewal attempt itself in the renew log (login-renew.ts).
  private ownPlanAuthFailed(detail: string) {
    const plan = this.plan, name = planName(plan) ?? "Plan";
    const repeat = Date.now() - this.lastAuthRetry < 60_000;
    this.setPhase("idle");
    if (this.provider) { // a provider plan has no login to renew here: the card signs it in again
      tlog("plan-auth", { conv: this.id, plan, provider: this.provider.spec.id, detail: JSON.stringify(detail.slice(0, 160)) });
      this.emit({ t: "plan_reauth", plan, name, provider: this.provider.spec.id });
      return;
    }
    void (async () => {
      let renewed = false;
      try { renewed = !repeat && isLoginPlan(plan) && await renewLogin(loginDir(homedir(), plan), undefined, "chat-auth-failed"); }
      catch (e) { tlog("plan-auth-error", { conv: this.id, plan, msg: JSON.stringify(String((e as Error)?.message ?? e).slice(0, 200)) }); }
      tlog("plan-auth", { conv: this.id, plan, renewed, repeat, login: isLoginPlan(plan), tokenLeftMin: Math.round(((planTokenExpiry(plan) ?? 0) - Date.now()) / 60_000), detail: JSON.stringify(detail.slice(0, 160)) });
      if (this.dropped) return;
      if (renewed && this.currentTurnText && this.id) {
        this.lastAuthRetry = Date.now();
        armResume({ convId: this.id, text: this.currentTurnText, resumeAt: Date.now() + 2000, createdAt: Date.now() });
        this.emit({ t: "notice", kind: "info", text: `${name} token renewed. Retrying` });
      } else {
        this.emit({ t: "plan_reauth", plan, name });
      }
    })();
  }

  async interrupt() {
    if (this.dropped) {
      tlog("dropped-refused", { conv: this.id, op: "interrupt" });
      return;
    }
    this.dropSwitchNext(); // stopped by the person: nothing starts by itself after it
    // Drop every pending ask (approvals -> Deny, ask_user -> unanswered) and open widget so the
    // chat does not remain "Waiting" with a dead question or widget after an interrupt.
    for (const askId of [...this.pendingAsks.keys()]) {
      this.answerAsk(askId, this.approvals.has(askId) ? "Deny" : "(the user did not answer)");
    }
    for (const widgetId of [...this.pendingWidgets.keys()]) {
      this.answerWidget(widgetId, { cancelled: true });
    }
    try { await (this.q as any)?.interrupt?.(); } catch {}
  }

  // An Allow / Deny card. An interrupt, a closed chat or no answer in time is Deny.
  private async askApproval(question: string, code: string): Promise<boolean> {
    if (this.closed) return false;
    const askId = `${this.id}-ask-${this.askCounter++}`;
    const meta: PendingAsk = { askId, question, code, approval: true, options: [{ label: "Allow" }, { label: "Deny" }] };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = await new Promise<string>((resolve) => {
      this.pendingAsks.set(askId, resolve);
      this.pendingAskMeta.set(askId, meta);
      this.approvals.add(askId);
      timer = setTimeout(() => this.answerAsk(askId, "Deny"), APPROVAL_TIMEOUT_MS);
      this.emit({ t: "ask", ...meta });
      { try { this.notifier?.({ sessionId: this.id, question: `${question}: ${code}`.slice(0, 200) }); } catch (e) { console.error("[approval] notify failed", e); } }
    });
    clearTimeout(timer);
    this.approvals.delete(askId);
    return answer === "Allow" && !this.closed;
  }

  // ProviderQueryArgs.startup: what the provider's engine would run by itself in this folder. An
  // Allow holds for this chat and these exact files.
  async startupGate(): Promise<string | null> {
    try {
      const found = this.provider?.spec.startupCommands?.(this.cwd);
      if (!found?.commands.length) return "";
      if (!approvalCards() || startupStore?.allowed(this.id) === found.hash) return found.hash; // the key still restarts on a change
      if (!(await this.askApproval("Folder hooks", found.commands.join("\n")))) return null;
      startupStore?.allow(this.id, found.hash);
      return found.hash;
    } catch (e) {
      console.error("[approval] folder hooks", e);
      return null;
    }
  }

  // The gate for a provider's tools (ProviderQueryArgs.approve): hooks, then the Allow / Deny card where the
  // install turns cards on (providerApprovals).
  // Anything that goes wrong is a refusal.
  async approveTool(asked: GateCall, hooks: ReturnType<typeof pluginHooks>): Promise<{ allow: boolean; reason?: string; input?: Record<string, unknown>; context?: string }> {
    let call = asked;
    try {
      const own = await this.toolHook("PreToolUse", call, {});
      const context = contextBlock(`PreToolUse:${call.name}`, own.context) || undefined;
      const refuse = (reason?: string) => ({ allow: false, reason, context });
      if (own.decision === "deny" || own.block) return refuse(own.reason || own.block);
      if (own.halt !== undefined) { void this.interrupt(); return refuse(own.halt || "Stopped by a hook"); }
      const plugins = await preToolHooks(hooks, own.input ? { ...call, input: own.input } : call, this.cwd);
      if (plugins.denial !== undefined) return refuse(plugins.denial);
      const input = plugins.input ?? own.input;
      if (input) call = { ...call, input };
      if (own.decision === "ask" && !(await this.askApproval(own.reason || call.name, approvalTarget(call)))) return refuse("Denied by the user");
      this.budget?.tool(); // here, not from the messages: a subagent's calls count too
      if (this.budget?.over) return { allow: false, reason: SETUP_OVER };
      if (this.closed) return { allow: false };
      this.stopBlocks = 0;
      const allow = !approvalCards() || !needsApproval(call, this.cwd, this.memory) || (await this.askApproval(call.name, approvalTarget(call)));
      if (allow) this.checkpoint(call);
      return { allow, ...(allow ? { input, context } : {}) };
    } catch (e) {
      console.error("[approval]", call.name, e);
      return { allow: false };
    }
  }

  // #region the terminal's commands go through the person's Bash hooks (terminal.ts), in a chat of any provider
  private shellHooks?: ChatHooks;
  private bashHook(event: "PreToolUse" | "PostToolUse", command: string, more: Record<string, unknown>): Promise<HookAnswer> {
    const transcript = () => (this.provider ? this.transcript() : join(configDir(), "projects", this.cwd.replace(/[^A-Za-z0-9]/g, "-"), `${this.id}.jsonl`));
    this.shellHooks ??= new ChatHooks({ cwd: this.cwd, env: { ...process.env, CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "sdk-ts", CT_PLAN: this.plan }, session: () => ({ id: this.id, transcript: transcript() }), wake: () => {} });
    const input = { command };
    return this.shellHooks.run(event, "Bash", { tool_name: "Bash", tool_input: input, tool_use_id: `term_${crypto.randomUUID().slice(0, 8)}`, ...more }, { tool: "Bash", input });
  }
  async beforeCommand(command: string): Promise<{ refused?: string; command: string; context: string }> {
    const r = await this.bashHook("PreToolUse", command, {}), now = typeof r.input?.command === "string" ? r.input.command : command;
    const no = r.decision === "deny" || r.halt !== undefined ? r.reason || r.halt || "Refused by a hook" : r.decision === "ask" && !(await this.askApproval(r.reason || "Terminal", now)) ? "Denied by the user" : undefined;
    return { ...(no !== undefined ? { refused: no } : {}), command: now, context: contextBlock("PreToolUse:Bash", r.context) };
  }
  async afterCommand(command: string, output: string): Promise<string> {
    const r = await this.bashHook("PostToolUse", command, { tool_response: { stdout: output, stderr: "", interrupted: false } });
    return [contextBlock("PostToolUse:Bash", r.context), r.block ? `<system-reminder>\nPostToolUse:Bash hook blocking error: ${r.block}\n</system-reminder>` : ""].filter(Boolean).join("\n");
  }
  // #endregion

  // #region hooks of a provider chat
  private toolHook(event: "PreToolUse" | "PostToolUse" | "PostToolUseFailure", call: GateCall, more: Record<string, unknown>): Promise<HookAnswer> {
    const input = { ...call.input };
    if (typeof input.file_path === "string" && !input.file_path.includes("://")) input.file_path = resolve(this.cwd, input.file_path);
    const edits = input.edits as { old_string?: string; new_string?: string }[] | undefined;
    // several edits in one call: a hook that knows only Edit's own fields sees the text of all of them
    if (call.name === "Edit" && Array.isArray(edits)) for (const k of ["old_string", "new_string"] as const) input[k] = edits.map((e) => e?.[k] ?? "").join("\n");
    return this.runHook(event, call.name, { ...agentFields(call.agent), tool_name: call.name, tool_input: input, tool_use_id: call.id, ...more }, { tool: call.name, input });
  }
  private async runHook(event: Parameters<ChatHooks["run"]>[0], target: string, fields: Record<string, unknown>, call?: { tool: string; input: Record<string, unknown> }): Promise<HookAnswer> {
    const r = (await this.claudeHooks?.run(event, target, fields, call)) ?? { context: [], notes: [] };
    for (const n of r.notes) this.emit({ t: "notice", kind: "info", ...noticeBody(noticeOf(n).text, n) });
    return r;
  }
  private async toolDone(call: GateCall, result: string, failed: boolean, hooks: ReturnType<typeof pluginHooks>): Promise<{ context?: string }> {
    await postToolHooks(hooks, call, result, this.cwd);
    const event = failed ? "PostToolUseFailure" : "PostToolUse";
    const r = await this.toolHook(event, call, failed ? { error: result } : { tool_response: call.name === "Bash" ? { stdout: result, stderr: "", interrupted: false } : result });
    if (r.halt !== undefined) void this.interrupt();
    const said = [contextBlock(`${event}:${call.name}`, r.context), r.block ? `<system-reminder>\n${event}:${call.name} hook blocking error: ${r.block}\n</system-reminder>` : ""].filter(Boolean).join("\n");
    return said ? { context: said } : {};
  }
  // What a Stop or SubagentStop hook says the model must still do, else null. After 8 in a row it may stop.
  private async stopHook(ev: { text: string; again: boolean; agent?: GateAgent }): Promise<string | null> {
    if (this.closed) return null;
    const event = ev.agent ? "SubagentStop" : "Stop";
    const r = await this.runHook(event, ev.agent?.type ?? "", { ...agentFields(ev.agent), ...(ev.agent ? { agent_transcript_path: ev.agent.transcript } : {}), stop_hook_active: ev.again, last_assistant_message: ev.text, background_tasks: [], session_crons: [] });
    if (r.halt !== undefined || (!r.block && !r.context.length)) return null;
    if (++this.stopBlocks > 8) { console.error(`[hooks] ${event}: 8 blocks in a row, the turn ends`); return null; }
    return `${event} hook feedback:\n${r.block ?? r.context.join("\n\n")}`;
  }
  // The hooks of one prompt: SessionStart first in a new process, then UserPromptSubmit. Null: a hook
  // refused the prompt, so the model never gets it.
  private async promptHooks(msg: SDKUserMessage, start: { source?: string }): Promise<SDKUserMessage | null> {
    if (!this.claudeHooks) return msg;
    this.stopBlocks = 0;
    if (this.hungWatch) { clearTimeout(this.hungWatch); this.hungWatch = undefined; } // the engine is not asked yet
    try {
      await this.compacted;
      const prompt = textOfContent(msg.message.content), command = /^\/compact(?:\s+([\s\S]*))?$/.exec(prompt.replace(HIDDEN_STRIP, "").trim());
      if (start.source) {
        const source = start.source;
        start.source = undefined;
        this.hookContext.push(contextBlock("SessionStart", (await this.runHook("SessionStart", source, { source, model: this.model })).context));
      }
      const r = command ? await this.runHook("PreCompact", "manual", { trigger: "manual", custom_instructions: command[1] ?? "" }) : await this.runHook("UserPromptSubmit", "", { prompt });
      if (this.closed) return null;
      if (r.block || r.halt !== undefined) { this.dropPrompt(prompt, r, !!command); return null; }
      if (command) return msg;
      const context = [...this.hookContext.splice(0), contextBlock("UserPromptSubmit", [...r.context, ...this.claudeHooks.takeLate()])].filter(Boolean).join("\n");
      return context ? ({ ...msg, context } as ProviderPrompt) : msg;
    } catch (e) { console.error("[hooks]", e); return msg; }
    finally { if (!this.closed) this.armHungWatch(); }
  }
  // A refused prompt, as the CLI records it: the reason and the message in a row of the transcript. One a
  // hook holds back (`continue: false`) shows only a reason it gives.
  private dropPrompt(prompt: string, r: HookAnswer, compaction: boolean): void {
    const why = r.block || r.halt || "";
    if (compaction) this.emit({ t: "notice", kind: "info", text: `Compaction failed: ${why || "stopped by a hook"}` });
    else if (why) {
      const row = { type: "system", subtype: "informational", content: `UserPromptSubmit operation blocked by hook:\n${why}\n\nOriginal prompt: ${prompt}` };
      try { const file = this.transcript(); mkdirSync(dirname(file), { recursive: true }); appendFileSync(file, JSON.stringify({ ...row, sessionId: this.id, cwd: this.cwd, timestamp: new Date().toISOString(), uuid: crypto.randomUUID() }) + "\n"); }
      catch (e) { console.error("[hooks] blocked prompt not saved:", e); }
      this.handle(row as unknown as SDKMessage);
    }
    this.handle({ type: "result", subtype: "success", is_error: false, session_id: this.id, usage: {}, modelUsage: {} } as unknown as SDKMessage);
  }
  private transcript(): string { return join(this.provider!.transcriptDir, this.cwd.replace(/[^A-Za-z0-9]/g, "-"), `${this.id}.jsonl`); }
  // Something the app or a hook sends by itself; nothing shows it as a message.
  private wakeByHook(text: string): void {
    if (this.dropped) {
      tlog("dropped-refused", { conv: this.id, op: "wakeByHook" });
      return;
    }
    if (this.closed) return;
    const msg = { ...userMsg(guardQuotes(text, this.id), false), origin: { kind: "task-notification" } } as unknown as SDKUserMessage;
    this.setPhase("waiting");
    if (this.waiter) { const w = this.waiter; this.waiter = undefined; w(msg); return; }
    this.queue.push(msg);
    void this.startRun({ resumeIfInited: true, reason: "wake-hook" });
  }
  // #endregion

  // The file as it is before this turn first writes it, for an edit-and-rerun.
  private checkpoint(call: GateCall): void {
    const path = call.input.file_path;
    if ((call.name !== "Write" && call.name !== "Edit") || typeof path !== "string" || !path) return;
    try { saveBefore(this.id, this.turnUuid, resolve(this.cwd, path.startsWith("file:///") ? fileURLToPath(path) : path)); }
    catch (e) { console.error("[checkpoint]", path, e); }
  }

  // Live status of every MCP server connected to this conversation (connected / failed /
  // needs-auth / pending / disabled), including the in-process ask_user server. Empty if not running.
  async mcpStatus(): Promise<McpServerStatus[]> {
    try { return (await this.q?.mcpServerStatus?.()) ?? []; } catch { return []; }
  }

  // MCP sign-in, through the SDK's control requests (present on the query object, not in its typings).
  // mcpAuthenticate starts the server's OAuth flow and answers with the URL the user opens; with a
  // redirectUri the provider sends the browser back to us, and mcpSubmitOAuthCallbackUrl hands the
  // full callback URL (code + state) to the CLI, which finishes the token exchange and stores it in
  // ~/.claude, so every chat sees the server signed in.
  async mcpAuthenticate(name: string, redirectUri?: string): Promise<{ authUrl?: string; requiresUserAction?: boolean; callbackExpected?: boolean; redirectScheme?: string; state?: string } | null> {
    const q = this.q as any;
    if (!q?.mcpAuthenticate) return null;
    return (await q.mcpAuthenticate(name, redirectUri)) ?? null;
  }
  async mcpSubmitCallback(name: string, callbackUrl: string): Promise<unknown> {
    const q = this.q as any;
    if (!q?.mcpSubmitOAuthCallbackUrl) throw new Error("not running");
    return q.mcpSubmitOAuthCallbackUrl(name, callbackUrl);
  }
  async mcpReconnect(name: string): Promise<void> {
    const q = this.q as any;
    if (!q?.reconnectMcpServer) throw new Error("not running");
    await q.reconnectMcpServer(name);
  }

  // Apply a new persisted MCP set to THIS already-running conversation without restarting it.
  // setMcpServers replaces the whole dynamic set, so we always re-include the ask_user server.
  // Returns which servers were added/removed and any connection errors (or null if not running).
  async applyMcpServers(stored: Record<string, McpServerConfig>) {
    if (!this.q?.setMcpServers) return null;
    const payload = { ...BUILTIN_MCP, ...browserTools(this, () => this.id), ...this.pluginServers, ...stored, ...(this.askServer ? { "app-ui": this.askServer } : {}), ...(this.chatsServer ? { chats: this.chatsServer } : {}), ...this.terminal };
    try { return await this.q.setMcpServers(payload); }
    catch (e: any) { this.emit({ t: "error", message: "setMcpServers: " + (e?.message || e) }); return null; }
  }

  // Re-read skills from disk for this running conversation (after a skill file was created or
  // edited from the Settings panel). Returns the refreshed skill list, or null if not running.
  async reloadSkills() {
    if (!this.q?.reloadSkills) return null;
    try { return await this.q.reloadSkills(); }
    catch (e: any) { this.emit({ t: "error", message: "reloadSkills: " + (e?.message || e) }); return null; }
  }

  // Boot the SDK query for a conversation that isn't live yet (resume, no turn), so an edit-and-rerun
  // has a query to call rewindFiles on. Waits until the session reports init.
  async bootForRewind(): Promise<void> {
    if (this.dropped) {
      tlog("dropped-refused", { conv: this.id, op: "bootForRewind" });
      return;
    }
    if (this.q) return;
    void this.startRun({ reopen: true, reason: "boot-rewind" });
    if (this.inFlight) await this.waitForInit();
  }

  private waitForInit(ms = 8000): Promise<void> {
    if (this.inited) return Promise.resolve();
    return new Promise<void>((res) => {
      let done = false;
      const finish = () => { if (done) return; done = true; clearTimeout(to); off(); res(); };
      const to = setTimeout(finish, ms);
      const off = this.subscribe((e) => { if (e.t === "init") finish(); }, true);
    });
  }

  // Edit an earlier user turn and re-run from there. (1) Roll files back to that turn's checkpoint
  // (best-effort — only sessions that ran with checkpointing have one). (2) Fork the transcript so
  // the edited turn and everything after it are dropped, then run the edited text on the new forked
  // session. forkAtUuid = the kept history's last transcript entry (null when editing the very first
  // turn -> start a fresh session). rewindToUuid = the edited user message's uuid (files restore to
  // its pre-turn state). The forked session's new id arrives on the next init event, which re-keys
  // the map and rebinds the client automatically.
  // dropped: the ids of the turns the edit removes, for a provider chat (provider-checkpoints.ts).
  async editTurn(forkAtUuid: string | null, rewindToUuid: string | null, text: string, cid?: string, dropped: string[] = []): Promise<RewindInfo> {
    if (this.dropped) {
      tlog("dropped-refused", { conv: this.id, op: "editTurn" });
      return { canRewind: false, error: "chat was reloaded" };
    }
    let rewind: RewindInfo = {};
    if (this.provider) {
      // the running turn must not write after its files went back
      try { this.q?.close(); } catch { /* gone */ }
      const r = restoreFiles(this.id, dropped);
      if (r.error) this.emit({ t: "notice", kind: "error", text: r.error });
      rewind = { canRewind: r.canRewind, error: r.error, filesChanged: r.filesChanged };
    } else if (rewindToUuid && this.q) {
      try {
        const r = await (this.q as any).rewindFiles?.(rewindToUuid);
        if (r) rewind = { canRewind: r.canRewind, error: r.error, filesChanged: r.filesChanged, insertions: r.insertions, deletions: r.deletions };
      } catch (e: any) { rewind = { canRewind: false, error: String(e?.message || e) }; }
    }
    if (this.dropped) {
      tlog("dropped-refused", { conv: this.id, op: "editTurn" });
      return { canRewind: false, error: "chat was reloaded" };
    }
    this.queue = [];
    if (forkAtUuid) { this.resume = this.id; this.forkAt = forkAtUuid; this.forkNext = true; }
    else { this.resume = undefined; this.forkAt = undefined; this.forkNext = false; setDelivered(this.id, false); this.carried = false; } // editing the first turn -> fresh session
    void this.startRun({ first: text, cid, human: true, replace: true, reopen: true, reason: "edit-turn" });
    return rewind;
  }

  // The user tapped an option (or dismissed) for an ask_user prompt.
  // person: the answer came from the page with a person behind it. Only that counts as their word (`said`).
  answerAsk(askId: string, answer: string, person = false): boolean {
    const resolve = this.pendingAsks.get(askId), card = this.pendingAskMeta.get(askId);
    if (!resolve) return false;
    if (person && card && !card.approval) this.noteSaid(answer, card.question);
    this.pendingAsks.delete(askId);
    this.pendingAskMeta.delete(askId);
    this.emit({ t: "ask_done", askId, answer });
    resolve(answer);
    if (!this.statusInfo().waiting) appNotices()?.answered(this.id);
    return true;
  }

  private cardsFile(): string | null {
    return appCardsFile() ?? (this.mcpFile ? join(dirname(this.mcpFile), "claude-app-cards.json") : null);
  }

  // Show a plug-in widget card and wait for the person. Used by show_widget and by plug-in tools
  // (ctx.showWidget). Same life cycle as an ask: a reconnect re-renders it, close cancels it.
  requestWidget(plugin: string, widget: string, props: Record<string, unknown>, title?: string): Promise<WidgetResult> {
    if (this.closed) return Promise.resolve({ cancelled: true });
    const widgetId = `${this.id}-widget-${this.widgetCounter++}`;
    const meta: PendingWidget = { widgetId, plugin, widget, props, ...(title ? { title } : {}) };
    return new Promise<WidgetResult>((resolve) => {
      this.pendingWidgets.set(widgetId, { meta, resolve });
      this.emit({ t: "widget", ...meta });
      { try { this.notifier?.({ sessionId: this.id, question: title || `${plugin}: ${widget}` }); } catch (e) { console.error("[widget] notify failed", e); } }
    });
  }

  // The widget sent its data (or was cancelled). False when no such widget is open.
  answerWidget(widgetId: string, result: WidgetResult): boolean {
    const w = this.pendingWidgets.get(widgetId);
    if (!w) return false;
    this.pendingWidgets.delete(widgetId);
    if (!this.statusInfo().waiting) appNotices()?.answered(this.id);
    this.emit({ t: "widget_done", widgetId, result });
    w.resolve(result);
    return true;
  }

  // In-process MCP server exposing an `ask_user` tool so Claude can ask with tappable options.
  // The handler emits an `ask` event to the client and blocks until answerAsk() resolves it.
  private makeAskServer() {
    return createSdkMcpServer({
      name: "app-ui",
      tools: [
        tool(
          "ask_user",
          "Ask the user a question and let them answer in the UI. PREFER this over asking in plain prose whenever you are offering a choice between a small set of options (yes/no, pick one of N, which approach, etc.). By default the user picks ONE tappable option; set multiSelect to let them choose several, and/or allowText to let them type a free-text answer (options may be omitted for a pure free-text prompt). Returns the user's answer as text.",
          {
            question: z.string().describe("The question to ask the user"),
            options: z.array(z.object({ label: z.string().describe("Short option label the user taps"), description: z.string().optional().describe("Optional one-line clarification") })).max(6).optional().describe("Up to 6 tappable options. Required unless allowText is true (a pure free-text prompt)."),
            multiSelect: z.boolean().optional().describe("Let the user select multiple options, then submit. The answer comes back as the chosen labels, comma-separated."),
            allowText: z.boolean().optional().describe("Show a free-text field so the user can type an answer instead of, or in addition to, tapping an option."),
          },
          async (args: { question: string; options?: { label: string; description?: string }[]; multiSelect?: boolean; allowText?: boolean }) => {
            if (this.closed) return { content: [{ type: "text" as const, text: "(conversation closed)" }] };
            const options = args.options ?? [];
            if (!options.length && !args.allowText) return { content: [{ type: "text" as const, text: "(ask_user needs at least one option, or allowText: true)" }] };
            const askId = `${this.id}-ask-${this.askCounter++}`;
            const meta: PendingAsk = { askId, question: args.question, options, multiSelect: args.multiSelect, allowText: args.allowText };
            const answer = await new Promise<string>((resolve) => {
              this.pendingAsks.set(askId, resolve);
              this.pendingAskMeta.set(askId, meta);
              this.emit({ t: "ask", askId, question: args.question, options, multiSelect: args.multiSelect, allowText: args.allowText });
              // Every open question is a notice: the turn hangs until the person sees it.
              { try { this.notifier?.({ sessionId: this.id, question: args.question, multiSelect: args.multiSelect, allowText: args.allowText }); } catch {} }
            });
            return { content: [{ type: "text" as const, text: answer }] };
          },
        ),
        tool(
          "notify_user",
          "Send the person a notice: in the app and as a push to their phone and watch, with a link to this chat. Use it only when they need to know now: they are waiting on this result, something needs them, or a long job they asked for ended or failed. Not for routine progress, not for a subagent's end, not as a sign-off. It returns at once and waits for nothing; use ask_user for a question that needs an answer.",
          {
            title: z.string().describe("What happened, a few words"),
            body: z.string().describe("One or two short sentences with the result or what is needed"),
            urgent: z.boolean().optional().describe("Wakes a sleeping phone and stays up until dismissed. Only for what cannot wait"),
          },
          async (args: { title: string; body: string; urgent?: boolean }) => {
            const n = appNotices();
            const r = n ? await n.raise(this.id, args) : { error: "Not sent: notices are off on this server" };
            return "error" in r ? { content: [{ type: "text" as const, text: r.error }], isError: true } : { content: [{ type: "text" as const, text: "Sent" }] };
          },
        ),
        tool(
          "pin_card",
          "Pin or update a live widget on the map (grouped under this chat's project) for a job the user will come back to check (a transfer, export, or long build with progress and ETA) or a metric watched for days (up to 30 days; outlives the chat). Never for a reply, a finished result, or routine status. Pin once, then have the running job or script update it directly with the command in the result so progress moves without a chat turn; pass eta or eta_minutes when it can be computed from a measured rate. Max 3 cards per chat, max 1 importance-3 per chat, max 40 live cards total. Pass id to update only the given fields in place (null clears a field; kind is fixed); unpin when done.",
          {
            id: z.string().optional().describe("Existing card id from this chat to update in place. Omit to pin a new card."),
            kind: z.enum(["progress", "number", "status", "series"]).optional().describe("Card display kind (required on create; fixed after creation)"),
            title: z.string().optional().describe("Short label for the card (required on create)"),
            text: z.string().nullable().optional().describe("Short detail or status line (null clears on update)"),
            value: z.number().nullable().optional().describe("Current number (for progress, number, or series cards; null clears on update)"),
            max: z.number().nullable().optional().describe("Maximum value (for progress cards; null clears on update)"),
            unit: z.string().nullable().optional().describe("Short unit label, e.g. %, MB/s, files (null clears on update)"),
            eta: z.union([z.number(), z.string()]).nullable().optional().describe("Expected end time: epoch ms, epoch seconds, +MINUTES, or local HH:MM (2026+; null clears on update)"),
            eta_minutes: z.number().nullable().optional().describe("Minutes from now until expected end time (null clears on update)"),
            tone: z.enum(["ok", "warn", "bad", "info"]).nullable().optional().describe("Visual tone for the state (null clears on update)"),
            importance: z.number().int().min(1).max(3).optional().describe("1 = low, 2 = default, 3 = stays readable when zoomed far out (max 1 per chat)"),
            minutes: z.number().min(1).max(43200).optional().describe("Minutes until the card expires (default 720 on create, max 43200 = 30 days; omitted on update keeps current expiry)"),
          },
          async (args: { id?: string; kind?: "progress" | "number" | "status" | "series"; title?: string; text?: string | null; value?: number | null; max?: number | null; unit?: string | null; eta?: number | string | null; eta_minutes?: number | null; tone?: "ok" | "warn" | "bad" | "info" | null; importance?: number; minutes?: number }) => {
            const cf = this.cardsFile();
            if (!cf) return { content: [{ type: "text" as const, text: "Cards are off on this server" }], isError: true };
            try {
              const project = await resolveCardProject(this.id);
              const r = pinCard(cf, this.id, { ...args, project });
              if ("error" in r) return { content: [{ type: "text" as const, text: r.error }], isError: true };
              const cmd = cardUpdateCommand(r.card.id);
              return { content: [{ type: "text" as const, text: `${r.card.id}\nUpdate from a job: ${cmd} [--max N] [--text S] [--eta +MINUTES|HH:MM|EPOCH] [--tone ok|warn|bad|info] [--minutes N]` }] };
            } catch (e) {
              console.error("[cards] pin_card failed:", e);
              return { content: [{ type: "text" as const, text: "Card not saved" }], isError: true };
            }
          },
        ),
        tool(
          "unpin_card",
          "Remove a card this chat pinned on the map when it no longer matters.",
          {
            id: z.string().describe("Id of the card to remove"),
          },
          async (args: { id: string }) => {
            const cf = this.cardsFile();
            if (!cf) return { content: [{ type: "text" as const, text: "Cards are off on this server" }], isError: true };
            try {
              const r = unpinCard(cf, this.id, args.id);
              return "error" in r ? { content: [{ type: "text" as const, text: r.error }], isError: true } : { content: [{ type: "text" as const, text: "Unpinned" }] };
            } catch (e) {
              console.error("[cards] unpin_card failed:", e);
              return { content: [{ type: "text" as const, text: "Card not removed" }], isError: true };
            }
          },
        ),
        tool(
          "show_widget",
          "Show a plug-in's widget card in the chat (for example a signature pad) and wait until the person submits it. Returns the submitted data as JSON, or {\"cancelled\":true}. The plug-ins and widgets available are listed in the system prompt.",
          {
            plugin: z.string().describe("Plug-in id"),
            widget: z.string().describe("Widget name in that plug-in"),
            props: z.record(z.string(), z.unknown()).optional().describe("Input for the widget, as its description lists"),
            title: z.string().optional().describe("Short card title"),
          },
          async (args: { plugin: string; widget: string; props?: Record<string, unknown>; title?: string }) => {
            if (!widgetSpec(args.plugin, args.widget)) return { content: [{ type: "text" as const, text: `No widget ${args.plugin}/${args.widget} in this app.` }], isError: true };
            const r = await this.requestWidget(args.plugin, args.widget, args.props || {}, args.title);
            return { content: [{ type: "text" as const, text: JSON.stringify(r) }] };
          },
        ),
        tool(
          "set_project_look",
          "Sets the monochrome icon and the colour the user's map shows for a project; pick a colour that fits the project and differs from its neighbours; use when the user asks or when a project you work in has none. With only `project` (or nothing) it returns the current look: colour, icon source and whether the map could use the image.",
          {
            project: z.string().optional().describe("Project name, id or folder name (defaults to this chat's own project)"),
            path: z.string().optional().describe("Path to an image file (png, jpeg, webp, svg, ico, max 1 MB)"),
            svg: z.string().optional().describe("Inline SVG for a simple monochrome glyph (max 20 KB): svg, g, path, circle, ellipse, rect, line, polyline, polygon, defs, clipPath, mask, title; shape, paint and transform attributes only; no style, comments or links"),
            color: z.string().optional().describe(`Project color: hue 0-359 or one of ${PROJECT_COLORS.join(", ")}`),
            clear: z.boolean().optional().describe("Remove custom icon and colour overrides and revert to defaults"),
          },
          async (args: { project?: string; path?: string; svg?: string; color?: string; clear?: boolean }) => {
            const h = projectIconsHost();
            const r = h ? await h.setLook(this.id, this.cwd, args) : { error: "Look not saved: project icons are off on this server" };
            return "error" in r ? { content: [{ type: "text" as const, text: r.error }], isError: true } : { content: [{ type: "text" as const, text: r.text }] };
          },
        ),
      ],
    });
  }

  // Live context-window usage (for the pie + compaction hint). Null if the SDK build lacks the
  // control method or the query isn't running yet.
  async contextUsage(): Promise<any | null> {
    try { return this.q ? await (this.q as any).getContextUsage() : null; } catch { return null; }
  }

  // Trigger a manual compaction. The CLI treats a "/compact" prompt as the compact command; the
  // resulting compact_boundary streams back as a normal compact event.
  compact() {
    if (this.dropped) {
      tlog("dropped-refused", { conv: this.id, op: "compact" });
      return;
    }
    if (this.closed) return;
    const msg: SDKUserMessage = { type: "user", message: { role: "user", content: "/compact" }, parent_tool_use_id: null } as any;
    if (this.waiter) { const w = this.waiter; this.waiter = undefined; w(msg); } else this.queue.push(msg);
    if (!this.running) return;
    this.compacting = true;
    // A compaction that never starts must not hold messages: idle this long after the ask means it did not.
    setTimeout(() => { if (this.compacting && this.phase === "idle") this.endCompaction(); }, 30_000).unref?.();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.running = false;
    this.starting = 0;
    registry.releaseRun(this);
    this.endLimitsClock();
    this.queue = [];
    if (this.hungWatch) { clearTimeout(this.hungWatch); this.hungWatch = undefined; }
    if (this.waiter) { const w = this.waiter; this.waiter = undefined; w(null); }
    for (const [, resolve] of this.pendingAsks) resolve("(the user did not answer)"); // unblock any pending ask
    this.pendingAsks.clear();
    this.pendingAskMeta.clear();
    for (const [, w] of this.pendingWidgets) w.resolve({ cancelled: true }); // unblock any open widget
    this.pendingWidgets.clear();
    const oldQ = this.q;
    this.q = undefined;
    try { oldQ?.close(); } catch {}
    this.claudeHooks?.close();
    this.emit({ t: "closed" });
  }

  // A provider's prompts go through the hooks first; ready: the chat has the id this run uses.
  private async *hookedInput(source: string, ready: Promise<void>, ...args: Parameters<Conversation["inputGen"]>): AsyncGenerator<SDKUserMessage> {
    const start = { source };
    for await (const m of this.inputGen(...args)) {
      await ready;
      const out = await this.promptHooks(m, start);
      if (out) yield out;
    }
  }
  private async *inputGen(first?: string, cid?: string, human = false, fromChat = false): AsyncGenerator<SDKUserMessage> {
    if (first !== undefined) {
      first = human ? defuse(first) : guardQuotes(first, this.id);
      this.currentTurnText = first; // re-sent if the subscription limit cuts this opening turn off
      this.currentTurnHuman = human;
      this.currentTurnFromChat = fromChat;
      this.runStart = this.log.length; // first turn's replay boundary
      const uuid = messageId(cid);
      if (!human) this.emit({ t: "notice", kind: "info", ...(fromChat ? chatNotice(first, this.id) : machineNotice(first)) });
      else this.emit({ t: "user", text: first, uuid, ...(cid ? { cid } : {}) });
      this.setPhase("starting");
      // the conversation's first turn: a Claude chat is asked for a title, a provider's plug-in supplies one
      if (this.provider) this.takeTitle = true; else { this.titleScan = true; this.titleBuf = ""; }
      const ask = this.provider ? "" : TITLE_DIRECTIVE + "\n\n";
      const msg = userMsg(this.carry(first) + first + (human ? this.refBlocks.get(first) ?? "" : "") + "\n\n" + ask + this.turnContext(), human, uuid, fromChat);
      // A setup chat's built-in message is stamped as the app's, so it reopens as a notice, not as typed.
      this.turnUuid = uuid;
      yield !human && setupChatOf(this.id) ? { ...msg, origin: { kind: "channel" as const, server: "setup" } } : msg;
    }
    while (!this.closed) {
      const next = this.queue.shift() ?? (await new Promise<SDKUserMessage | null>((res) => { this.waiter = res; }));
      if (next === null || this.closed) return;
      this.turnUuid = next.uuid ?? "";
      yield next;
    }
  }

  // Start the SDK query. `first` is the opening user turn for a brand-new chat;
  // omit it when resuming (the client sends the next turn via send()).
  // Public entry point into the single startRun() choke point.
  run(first?: string, cid?: string, human = false, fromChat = false): Promise<void> {
    return this.startRun({ first, cid, human, fromChat, reason: first !== undefined ? "first" : this.resume ? "resume" : "new" });
  }

  // The single choke point that starts or restarts a process for this chat. Every path (run(),
  // send() reopen/plan-restart/requery, recycleHungQuery(), wakeByHook(), bootForRewind(), editTurn())
  // enters here so check, optional replacement teardown, and claim run in one synchronous step with
  // no await between check and claim.
  private startRun(opts: {
    first?: string;
    cid?: string;
    human?: boolean;
    fromChat?: boolean;
    replace?: boolean;
    reopen?: boolean;
    resumeIfInited?: boolean;
    reason: string;
  }): Promise<void> {
    if (this.dropped) {
      tlog("dropped-refused", { conv: this.id, path: opts.reason });
      this.queue = [];
      this.emit({ t: "error", message: "Send failed: chat was reloaded" });
      this.setPhase("idle");
      return Promise.resolve();
    }
    if (opts.reopen && this.closed) {
      this.closed = false;
      this.runGen++;
      this.running = false;
      this.starting = 0;
    }
    if (this.closed) {
      this.setPhase("idle");
      return Promise.resolve();
    }
    if (!opts.replace && this.inFlight) {
      if (opts.first !== undefined) this.send(opts.first, opts.cid, !!opts.human, undefined, !!opts.fromChat);
      return Promise.resolve();
    }
    if (opts.resumeIfInited && !this.resume && this.inited) this.resume = this.id;
    let oldQ: Query | undefined;
    if (opts.replace) {
      oldQ = this.q;
      this.q = undefined;
      this.runGen++; // supersede the old run so its finally stays quiet
      this.running = false;
      this.starting = 0;
      if (this.waiter) { const w = this.waiter; this.waiter = undefined; w(null); }
    }
    const claim = registry.claimRun(this);
    if (claim === "dropped") {
      tlog("dropped-refused", { conv: this.id, path: opts.reason });
      this.queue = [];
      this.emit({ t: "error", message: "Send failed: chat was reloaded" });
      this.setPhase("idle");
      if (oldQ) { try { oldQ.close(); } catch { /* */ } }
      return Promise.resolve();
    }
    if (claim === "duplicate") {
      tlog("dup-refused", { conv: this.id, path: opts.reason });
      this.queue = [];
      this.emit({ t: "error", message: "Send failed: session already running" });
      this.setPhase("idle");
      if (oldQ) { try { oldQ.close(); } catch { /* */ } }
      return Promise.resolve();
    }
    if (opts.reason === "requery") tlog("requery", { conv: this.id });
    // Claim synchronously BEFORE any await (mcpServersForQuery, bridgeMcp, etc.).
    const myGen = ++this.runGen;
    const start = this.starting = ++this.startSeq;
    if (oldQ) { try { oldQ.close(); } catch { /* old run's finally is superseded -> stays silent */ } }
    return (async () => {
      try { await this.launch(myGen, opts.first, opts.cid, !!opts.human, !!opts.fromChat); }
      finally {
        if (this.starting === start) this.starting = 0; // a refusal or a throw before the query
        if (!this.inFlight) registry.releaseRun(this);
      }
    })();
  }

  private async launch(myGen: number, first?: string, cid?: string, human = false, fromChat = false) {
    // One process per session id (session-lock.ts). A plain resume of an id that a terminal tab or
    // another process runs is refused here, whichever path asked: start, reopen, requery, recycle,
    // restart-wake, auto-resume. A fork is let through: it only reads the transcript and runs under a new id.
    if (this.resume && !this.forkNext) {
      const held = sessionHolders(this.resume);
      if (held.length) {
        tlog("refuse", { conv: this.id, why: "held", pid: held[0].pid, entrypoint: held[0].entrypoint });
        this.queue = []; // never deliver this turn later, into a session the user did not mean
        this.emit({ t: "error", message: heldMessage(held[0]) });
        this.setPhase("idle");
        return;
      }
    }
    // Fork options for an edit-and-rerun: resume the current session but truncate at forkAt (drop
    // the edited turn + everything after) into a new forked session. One-shot: cleared after use.
    const forkOpts = this.forkNext ? { ...(this.forkAt ? { resumeSessionAt: this.forkAt } : {}), forkSession: true } : {};
    this.forkNext = false; this.forkAt = undefined;
    this.askServer = this.makeAskServer(); // cache so a live setMcpServers can re-include it
    this.chatsServer = chatsServer(this);
    this.terminal = terminalReady() ? { terminal: terminalServer(this) } : {};
    const run = this.provider ? undefined : crypto.randomUUID(); // names this process to the plug-ins: CT_RUN in its environment
    const pluginBind = { conversationId: this.id, run, cwd: this.cwd, requestWidget: (p: string, w: string, props: Record<string, unknown>, title?: string) => this.requestWidget(p, w, props, title) };
    this.pluginServers = pluginMcpServers(pluginBind);
    const hooks = pluginHooks(pluginBind); // plug-in pre/post tool hooks (an approval gate shows a widget and waits)
    // Persisted MCP servers (managed from the Settings panel) connect alongside the always-present
    // in-process ask_user server. A missing/empty file just yields {}.
    let stored: Record<string, McpServerConfig> = {};
    if (this.mcpFile) { try { stored = await mcpServersForQuery(this.mcpFile); } catch {} }
    // replaced or closed while it started; closed leaves no turn, so the next send starts one
    if (myGen !== this.runGen || this.closed) { if (this.closed) this.setPhase("idle"); return; }
    const spawn = spawnQueryOpts(this.spawnName, !!this.resume);
    // The child gets this chat's plan and that plan's current token (re-read from its credentials file).
    this.plan = this.usable(this.planChoice); this.runModel = this.model; this.tokenUsed = this.plan === "shared" ? undefined : planToken(this.plan) ?? undefined;
    this.spawnAt = Date.now();
    const effort = this.runEffort = this.wantEffort();
    if (effort) tlog("effort", { conv: this.id, effort, at: "start" });
    if (first !== undefined && human && !this.resume && !this.inited) this.firstText = first;
    let bridge: McpBridge | undefined;
    // every path to an engine (restart-wake included): no plan to run on, nothing is started
    if (this.provider && this.plan === "shared" && !sharedPlan(this.provider)) {
      this.queue = [];
      this.emit({ t: "error", message: `Connect a ${this.provider.spec.label} plan in Settings` });
      this.setPhase("idle");
      return;
    }
    if (this.provider) {
      // A plug-in provider: same message loop, its own engine. No Claude preset or token.
      // Its CLI cannot call into this process, so the in-process servers go behind a loopback bridge.
      // read at each launch, so an edit applies to the next chat or reopen
      const own = providerInstructions(this.provider.spec.id, this.cwd);
      const digest = setupDigestOf(this.id);
      this.memory = setupChatOf(this.id) === this.provider.spec.id ? { ...own.access, readOnly: [...own.access.readOnly, ...(digest ? [digest] : [])], writable: instructionFiles(this.provider.spec.id) } : own.access;
      const sys = APP_UI_SYSTEM_APPEND + memoryPrompt() + browserPrompt() + terminalPrompt() + pluginPrompt() + own.text;
      bridge = await bridgeMcp({ ...BUILTIN_MCP, ...browserTools(this, () => this.id), ...this.pluginServers, ...stored, "app-ui": this.askServer!, chats: this.chatsServer, ...this.terminal });
      if (myGen !== this.runGen || this.closed) { bridge.close(); if (this.closed) this.setPhase("idle"); return; }
      const home = planHome(this.plan), known = !this.resume && !this.inited && UUID_RE.test(this.id);
      const env = { ...process.env, ...spawn.env, ...this.provider.spec.plans?.env?.(home), CT_PROVIDER_PLAN: this.plan, CT_CHAT: this.id, [CHAT_ENV]: this.id };
      this.claudeHooks?.close();
      // as Claude Code's own; the ration hook must not take this chat for one on the shared Claude plan
      // the setup chat is the app's own job, on a budget
      this.claudeHooks = setupChatOf(this.id) ? undefined : new ChatHooks({
        cwd: this.cwd, env: { ...env, CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "sdk-ts", CT_PLAN: this.plan === "shared" ? this.provider.spec.id : this.plan },
        session: () => ({ id: this.id, transcript: this.transcript() }), wake: (text) => this.wakeByHook(text),
      });
      this.hookContext = [];
      // an edit or a fresh start gets its id from the engine: the hooks wait for it
      const ready = known || (this.resume && !("forkSession" in forkOpts)) ? Promise.resolve() : Promise.race([new Promise<void>((r) => { this.named = r; }), Bun.sleep(2000)]);
      this.q = this.provider.spec.query({
        prompt: this.hookedInput("forkSession" in forkOpts ? "fork" : this.resume ? "resume" : "startup", ready, first, cid, human, fromChat),
        options: {
          cwd: this.cwd, ...(this.model ? { model: this.model } : {}), ...(this.resume ? { resume: this.resume } : {}),
          ...(known ? { sessionId: this.id } : {}),
          systemPrompt: sys, mcpServers: bridge.servers as Record<string, McpServerConfig>,
          env, transcriptDir: this.provider.transcriptDir,
          skills: claudeSkills(this.cwd).filter((s) => !Array.isArray(this.skills) || this.skills.includes(s.name)),
          planHome: home, ...forkOpts,
          approve: (call) => this.approveTool(call, hooks),
          startup: () => this.startupGate(),
          done: (call, result, failed) => this.toolDone(call, result, !!failed, hooks),
          stop: (ev) => this.stopHook(ev),
          agentStart: async (agent) => contextBlock("SubagentStart", (await this.runHook("SubagentStart", agent.type, agentFields(agent))).context) || null,
        },
      }) as unknown as Query;
    } else this.q = query({
      prompt: this.inputGen(first, cid, human, fromChat),
      options: {
        cwd: this.cwd,
        // Replace Claude Code's bare "Continue from where you left off." with a prompt that says a
        // restart interrupted the turn and to pick the work back up (see RESUME_PROMPT).
        env: { ...process.env, ...chatPlanEnv(this.plan), CLAUDE_CODE_RESUME_PROMPT: RESUME_PROMPT, ...spawn.env, [CHAT_ENV]: this.id, CT_RUN: run },
        ...(spawn.extraArgs ? { extraArgs: spawn.extraArgs } : {}),
        ...(this.model ? { model: this.model } : {}),
        ...(effort ? { effort } : {}),
        ...(this.resume ? { resume: this.resume } : {}),
        // A brand-new chat runs under the id it was created with (a UUID made at /app/api/start), so
        // the start reply already carries the real session id. Only on the very first run: a later
        // fresh session (editing the first turn) must get a new id, never reuse this one.
        ...(!this.resume && !this.inited && UUID_RE.test(this.id) ? { sessionId: this.id } : {}),
        ...forkOpts,
        ...(this.skills ? { skills: this.skills } : {}), // which skills this chat may use
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        includePartialMessages: true, // stream text + thinking tokens live
        // Opus 5.5 returns the short notes it writes between tool calls as progress-update thinking
        // blocks, empty at the default display:"omitted" — so the chat would go quiet between tools.
        // display:"summarized" asks for that text back; we already render thinking deltas streaming.
        thinking: { type: "adaptive", display: "summarized" }, // let Claude think; we render it streaming
        autoCompactEnabled: true, // compact automatically before the context window fills (default, set explicit)
        enableFileCheckpointing: true, // back up files before edits so an edit-and-rerun can roll them back (Query.rewindFiles)
        systemPrompt: { type: "preset", preset: "claude_code", append: APP_UI_SYSTEM_APPEND + memoryPrompt() + browserPrompt() + terminalPrompt() + pluginPrompt() }, // keep Claude Code's prompt + teach it the chat UI's inline images/artifacts
        ...(Object.keys(hooks).length ? { hooks } : {}),
        mcpServers: { ...BUILTIN_MCP, ...browserTools(this, () => this.id), ...this.pluginServers, ...stored, "app-ui": this.askServer, chats: this.chatsServer, ...this.terminal }, // built-ins + plug-ins + ask_user/show_widget + chats + any managed servers
      },
    });
    if (first === undefined && !this.inited) this.setPhase("starting"); // a resume: the subprocess is coming up before any turn is queued
    this.running = true;
    this.starting = 0;
    this.freshProcess = true;
    try {
      for await (const m of this.q) this.handle(m);
    } catch (e: any) {
      if (myGen === this.runGen) { tlog("error", { conv: this.id, msg: JSON.stringify(String(e?.message || e).slice(0, 200)) }); this.emit({ t: "error", message: String(e?.message || e) }); }
      this.armRateLimitedResume(); // backstop: the query threw while rate-limited -> still auto-resume
    } finally {
      bridge?.close();
      // Superseded by a refork -> stay silent; the new run owns the stream now.
      if (myGen === this.runGen) {
        this.running = false;
        this.waiter = undefined; // the dead query's input still waits: a message put there would start no run
        this.liveUsage = [];
        this.clearHeldWork(); // it died with the process
        this.setPhase("idle"); // emits busy:false itself if it was busy
        tlog("closed", { conv: this.id, listeners: this.subs.size });
        this.emit({ t: "closed" });
      }
    }
  }

  // Reset time (unix ms) for a rate-limit rejection: prefer the event's own resetsAt (epoch s or
  // ms), else fall back to the cached subscription snapshot's matching window.
  private resetAtFrom(info: any): number | null {
    const raw = info?.resetsAt;
    if (typeof raw === "number" && isFinite(raw) && raw > 0) return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
    const snap = getSubscriptionUsage();
    const iso = String(info?.rateLimitType || "").startsWith("seven_day") ? snap?.sevenDay?.resetsAt : snap?.fiveHour?.resetsAt;
    const t = iso ? Date.parse(iso) : NaN;
    return isFinite(t) ? t : null;
  }

  // If the turn just ended was rejected by the subscription limit, queue it to auto-resume at reset.
  private armRateLimitedResume(): void {
    const rl = this.pendingRateLimit;
    this.pendingRateLimit = null;
    if (!rl || !this.currentTurnText || !this.id) return;
    try {
      armResume({ convId: this.id, text: this.currentTurnText, resumeAt: rl.resumeAt, rateLimitType: rl.type, createdAt: Date.now() });
      this.emit({ t: "notice", kind: "info", text: limitNoticeText(rl.resumeAt) });
    } catch { /* */ }
  }

  // Withhold text until we know whether the reply opens with <title>...</title>. Emits the title as
  // its own event and streams only the real answer. Bounded: at most the first line is buffered.
  private scanTitle(text: string, bid?: string) {
    this.titleBuf += text;
    const lead = this.titleBuf.replace(/^\s+/, "");
    const open = "<title>";
    if (lead.length < open.length && open.startsWith(lead)) return; // still might be "<title>", wait
    if (lead.startsWith(open)) {
      const end = this.titleBuf.indexOf("</title>");
      if (end < 0) { if (this.titleBuf.length > 200) this.flushTitle(bid); return; } // wait for close (capped)
      else {
        const title = this.titleBuf.slice(this.titleBuf.indexOf(open) + open.length, end).replace(/\s+/g, " ").trim().slice(0, 80);
        if (title) this.emit({ t: "title", title });
        const rest = this.titleBuf.slice(end + "</title>".length).replace(/^\s*\n/, "");
        this.titleScan = false; this.titleBuf = "";
        if (rest) this.emit({ t: "text_delta", text: rest, bid });
      }
      return;
    }
    this.flushTitle(bid); // the reply did not open with a title -> emit the buffer as normal text
  }
  private flushTitle(bid?: string) {
    if (!this.titleScan) return;
    const buf = this.titleBuf; this.titleScan = false; this.titleBuf = "";
    if (buf) this.emit({ t: "text_delta", text: buf, bid });
  }

  private handle(m: SDKMessage) {
    const anyM = m as any;
    // The query is alive: any message clears the hung-query watchdog until the next send arms it.
    this.lastMsgAt = Date.now();
    if (this.hungWatch) { clearTimeout(this.hungWatch); this.hungWatch = undefined; }
    if (anyM.session_id && anyM.session_id !== this.id) { copyHandoff(this.id, anyM.session_id); copyCheckpoints(this.id, anyM.session_id); chatRenamed(this.id, anyM.session_id); quotesRenamed(this.id, anyM.session_id); browserRenamed(this.id, anyM.session_id); void terminalRenamed(this.id, anyM.session_id).catch((e) => console.error("[terminal] rename:", e)); const cf = this.cardsFile(); if (cf) try { cardsRenamed(cf, this.id, anyM.session_id); } catch (e) { console.error("[cards] rename failed:", e); } this.id = anyM.session_id; }
    switch (m.type) {
      case "system":
        if (anyM.subtype === "title" && this.takeTitle) {
          const title = String(anyM.title ?? "").replace(/<\/?title>/gi, "").replace(/\s+/g, " ").trim().slice(0, 80);
          if (title) { providerTitleHook?.(this.id, title); this.emit({ t: "title", title }); }
        }
        if (anyM.subtype === "turn_usage" && this.midTurn) {
          this.liveUsage = ((anyM.rows as any[]) || []).map((r) => ({ model: String(r.model), tokens: { input: r.usage?.input_tokens || 0, output: r.usage?.output_tokens || 0, cacheRead: r.usage?.cache_read_input_tokens || 0, cacheWrite: r.usage?.cache_creation_input_tokens || 0 } }));
          break;
        }
        if (anyM.subtype === "init") {
          this.named?.(); this.named = undefined;
          this.inited = true;
          this.bgTasks.clear(); // display only: a chat with a standing watcher reads idle again after its next turn
          // The CLI sends init at the start of EVERY turn, not once per process, and does not re-send the
          // task list. Clearing the held work here made any turn after the one that armed a watcher
          // forget it (2026-12-25 04:56: four chats with armed check-ins, 0 woken). Only a new
          // process starts with none.
          if (this.freshProcess) { this.freshProcess = false; this.clearHeldWork(); }
          // The model the user CHOSE (an alias like "opus", or a pinned id) is what drives the query and
          // what the selector shows. anyM.model is only what that choice resolved to today: overwriting
          // the choice with it would pin a chat to the version of the moment.
          const chosen = this.runModel || String(anyM.model ?? "");
          this.turnModel = chosen;
          this.emit({ t: "init", sessionId: anyM.session_id || this.id, model: chosen, cwd: anyM.cwd, plan: this.plan });
          appSessionHook?.(String(anyM.session_id || this.id));
          this.emit({ t: "model", model: chosen });
          this.emit({ t: "plan", plan: this.plan });
          if (!this.provider) this.emit({ t: "effort", effort: this.effort ?? "auto" });
          if (this.model && anyM.session_id) modelChoiceHook?.(anyM.session_id, this.model);
          // a new chat, or a fork under its new id, keeps the pick
          if (!this.provider && anyM.session_id) effortChoiceHook?.(anyM.session_id, this.effort);
          // The plan this process runs on, for the usage counters (by session and start time), and
          // the chat's pick, so a reopened chat comes back on its own plan.
          recordSessionPlan(String(anyM.session_id || this.id), this.plan, this.spawnAt);
          planChoiceHook?.(String(anyM.session_id || this.id), this.planChoice);
          if (this.phase === "starting") this.setPhase("waiting");
          // An MCP server that failed to connect is the classic silent pre-model stall. Say so.
          // needs-auth / disabled are standing states (a plugin nobody signed in to), posted on every
          // start and resume as noise (Filip, 2026-11-08); only an actual failure is worth a line.
          for (const m of (anyM.mcp_servers as { name: string; status: string }[] | undefined) || []) if (m.status && !["connected", "needs-auth", "disabled", "pending"].includes(m.status)) this.emit({ t: "notice", kind: "info", text: `MCP server "${m.name}" ${m.status}.` });
          // The context window for this model, once. Every later context event carries it.
          void this.contextUsage().then((cu) => { if (cu?.raw_max_tokens) { this.ctxMax = cu.raw_max_tokens; this.emit({ t: "context", used: cu.total_tokens || 0, max: this.ctxMax }); } });
        }
        // The SDK retries an overloaded or erroring API with widening backoff and reports each
        // attempt here. Nothing surfaced them, so a three-minute retry storm looked like a chat that
        // had simply stopped: ten 529s on one turn, three minutes of a bare typing indicator, then a
        // terminal "API Error: 529 Overloaded". Report the first, then every fifth.
        else if (anyM.subtype === "api_error") {
          this.apiErrors++;
          if (this.apiErrors === 1 || this.apiErrors % 5 === 0) this.emit({ t: "notice", kind: "info", ...apiErrorNotice(anyM.error, this.apiErrors) });
          this.setPhase("retrying", `${this.apiErrors} \u00d7 ${String(anyM.error?.formatted || anyM.error?.message || "API error").slice(0, 60)}`);
        }
        else if (anyM.subtype === "compact_boundary") {
          const md = compactMeta(anyM);
          if (this.claudeHooks) this.compacted = (async () => {
            await this.runHook("PostCompact", md.trigger, { trigger: md.trigger, compact_summary: "" });
            this.hookContext.push(contextBlock("SessionStart", (await this.runHook("SessionStart", "compact", { source: "compact", model: this.model })).context));
          })().catch((e) => console.error("[hooks] compact", e));
          this.emit({ t: "compacting", active: false });
          this.emit({ t: "compact", trigger: md.trigger, preTokens: md.preTokens, postTokens: md.postTokens, durationMs: md.durationMs });
          if (this.phase === "compacting") this.setPhase("waiting");
          this.endCompaction();
          if (md.postTokens) this.emit({ t: "context", used: md.postTokens, ...(this.ctxMax ? { max: this.ctxMax } : {}) });
          // The one line that says a compaction actually reached the clients: without it a missing
          // "Compacted" card can't be told apart from a compaction that never emitted a boundary.
          tlog("compact", { conv: this.id, trigger: md.trigger, pre: md.preTokens, post: md.postTokens, ms: md.durationMs, listeners: this.subs.size });
        }
        // This SDK build reports compaction progress via a status message (compacting -> null with a
        // compact_result), THEN the compact_boundary above. Drive the banner from it so auto-compaction
        // shows progress too, and surface a failed compaction instead of a silently stuck banner.
        else if (anyM.subtype === "status" && (anyM.status === "compacting" || anyM.compact_result)) {
          if (anyM.status === "compacting") { this.compacting = true; this.emit({ t: "compacting", active: true }); this.setPhase("compacting"); }
          else if (anyM.compact_result === "failed") { this.emit({ t: "compacting", active: false }); this.emit({ t: "notice", kind: "info", text: "Compaction failed: " + (anyM.compact_error || "unknown") }); if (this.phase === "compacting") this.setPhase("waiting"); this.endCompaction(); }
        }
        // Level signal: the full set of live background tasks after any membership change. REPLACE
        // semantics (never pair the task_started/notification edges). Ambient = CLI housekeeping, not
        // user work, so excluded from the busy indicator. A change here can flip busy without a phase
        // change, so emit the busy edge ourselves.
        else if (anyM.subtype === "background_tasks_changed") {
          const next = new Set<string>();
          const all = new Set<string>();
          for (const t of (anyM.tasks as any[]) || []) if (t && t.task_id) { all.add(String(t.task_id)); if (!t.ambient) next.add(String(t.task_id)); }
          this.liveTasks = all;
          this.liveTaskInfo = ((anyM.tasks as any[]) || []).filter((t) => t && t.task_id).map((t) => ({ type: String(t.task_type || "task"), description: String(t.description || ""), ambient: !!t.ambient }));
          const wasBusy = this.busy;
          this.bgTasks = next;
          if (wasBusy !== this.busy) this.emit({ t: "busy", busy: this.busy });
        }
        // Background subagent activity + cross-session messages, surfaced inline so the thread
        // shows work spun off to other agents (Claude Code's task/notification stream).
        else if (anyM.subtype === "task_progress" && anyM.tool_use_id) {
          const u = anyM.usage || {};
          this.emit({ t: "agent_progress", id: String(anyM.tool_use_id), tokens: u.total_tokens, toolUses: u.tool_uses, durationMs: u.duration_ms, lastTool: anyM.last_tool_name, subagentType: anyM.subagent_type, description: anyM.description });
        }
        // A task with a tool_use_id has its own card (the Agent / background Bash tool card), which
        // shows start, progress and agent_done. A notice row for it as well was a duplicate "started"
        // line (Filip 2026-11-18). Only a task with no card gets a notice row. The transcript replay
        // (agent_done only) already behaves this way.
        else if (anyM.subtype === "task_started") {
          if (!anyM.tool_use_id) this.emit({ t: "notice", kind: "task", text: String(anyM.description || "background task"), status: "started" });
        }
        else if (anyM.subtype === "task_notification") {
          if (anyM.tool_use_id) this.emit({ t: "agent_done", id: String(anyM.tool_use_id), status: anyM.status || "completed", summary: anyM.summary ? String(anyM.summary).slice(0, 400) : undefined });
          else {
            const extra = anyM.usage ? ` (${anyM.usage.total_tokens || 0} tokens, ${anyM.usage.tool_uses || 0} tools)` : "";
            this.emit({ t: "notice", kind: "task", text: String(anyM.summary || "background task") + extra, status: String(anyM.status || "done") });
          }
        }
        else if (anyM.subtype === "informational" && hookBlockNotice(anyM)) {
          this.emit({ t: "notice", kind: "error", ...hookBlockBody(anyM) });
          tlog("hook-blocked", { conv: this.id, text: hookBlockNotice(anyM) });
        }
        else if (anyM.subtype === "notification") {
          const isPeer = anyM.triggeredBy === "peer-send-message" || anyM.provenance === "peer-send-message";
          this.emit({ t: "notice", kind: isPeer ? "peer" : "info", text: String(anyM.text || ""), from: anyM.from || anyM.sender });
        }
        break;
      case "stream_event": {
        // live token streaming (includePartialMessages): text + thinking deltas
        if (anyM.parent_tool_use_id) break; // a subagent's stream belongs to its Task card, not the reply
        const ev = anyM.event;
        if (ev?.type === "message_start") this.curMsgId = ev.message?.id || anyM.uuid || String(Date.now());
        // Every block is addressed as <message id>:<block index>, straight from the API stream. The
        // client appends a delta to ITS block, never to "the last item", so nothing that lands
        // between two deltas (a tool card, a task notice, a message from another device) can split a
        // paragraph any more.
        const bid = `${this.curMsgId}:${ev?.index ?? 0}`;
        if (ev?.type === "content_block_start") {
          const cb = ev.content_block;
          // A tool_use block opening = the text just before it was narration, not the final answer.
          // A reply may open with a tool call (Gemini does): with nothing buffered, keep looking for the title.
          if (cb?.type === "tool_use") { if (this.titleBuf) this.flushTitle(bid); this.emit({ t: "tool_start", id: cb.id, name: cb.name }); this.setPhase("tool", cb.name); }
          else if (cb?.type === "thinking") this.setPhase("thinking");
          else if (cb?.type === "text") this.setPhase("writing");
        }
        if (ev?.type === "content_block_delta") {
          const d = ev.delta;
          if (d?.type === "text_delta" && d.text) { if (this.titleScan) this.scanTitle(d.text, bid); else this.emit({ t: "text_delta", text: d.text, bid }); }
          else if (d?.type === "thinking_delta") {
            // subscription auth redacts the thinking text (d.thinking === ""); we still get
            // estimated_tokens progress, so surface a live "thinking" indicator either way.
            if (d.thinking) this.emit({ t: "thinking_delta", text: d.thinking, bid });
            else this.emit({ t: "thinking_progress", tokens: d.estimated_tokens || 0, bid });
          }
        }
        if (ev?.type === "content_block_stop") this.emit({ t: "block_end", bid });
        break;
      }
      case "assistant": {
        // A synthetic "You've hit your session limit" message means the turn was refused. It is not
        // a rate_limit_event, so without this the auto-resume never armed and the user got the bare
        // sentence instead of the notice. Arm from the message's own clock time.
        if (anyM.message?.model === "<synthetic>") {
          const t = textOfContent(anyM.message?.content);
          // A provider says so with `error`; the text patterns are the Claude CLI's own.
          if (this.plan !== "shared" && (anyM.error === "authentication_failed" || (!this.provider && OWN_AUTH_RE.test(t)))) {
            this.ownPlanAuthFailed(t);
            break;
          }
          // A provider's plan is used up (`limit`): the same notice and the same resume as Claude's.
          if (this.provider && anyM.limit) {
            const at = Number(anyM.limit.resetsAt);
            if (at > 0) { this.pendingRateLimit = { resumeAt: at }; this.setPhase("limited"); break; }
          }
          if (!this.provider && SESSION_LIMIT_RE.test(t)) {
            if (!this.pendingRateLimit) {
              const at = sessionLimitResetAt(t) ?? this.resetAtFrom({});
              if (at) this.pendingRateLimit = { resumeAt: at, type: "five_hour" };
            }
            break; // armRateLimitedResume() emits the notice when the turn ends
          }
          // Any other synthetic text is a report ABOUT the turn, not part of the reply. It never
          // streams as deltas, so the live path dropped it and the chat showed nothing at all until
          // a reload replayed the transcript. Surface it now: failures as a notice, the rest as text.
          if (t.trim()) {
            // Synthetic text is never Claude's own words, so it is never rendered as Claude's reply.
            this.emit({ t: "notice", kind: "info", ...(API_ERROR_RE.test(t.trim()) ? { text: t.trim() } : noticeOf(t)) });
            break;
          }
        }
        // Context occupancy is what the API just read to produce this message: input + cache. It is
        // on every assistant message, so the ring follows the turn instead of a poll after it.
        if (!anyM.parent_tool_use_id) {
          const u = anyM.message?.usage;
          const used = u ? (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) : 0;
          if (used > 0) this.emit({ t: "context", used, ...(this.ctxMax ? { max: this.ctxMax } : {}) });
        }
        // The finished message is in the transcript now: its closed blocks are no longer open.
        if (!anyM.parent_tool_use_id) for (const [bid, b] of this.open) if (b.closed) this.open.delete(bid);
        // text + thinking are streamed above via stream_event; from the aggregated
        // message we only need tool_use (its input is complete here).
        const blocks = (anyM.message?.content as any[]) || [];
        for (const b of blocks) {
          if (b?.type !== "tool_use") continue;
          if (b.name === "mcp__app-ui__ask_user" || b.name === "mcp__app-ui__show_widget") { this.askToolUseIds.add(b.id); continue; } // the ask/widget card renders this, not a raw tool card
          this.noteScheduling(b.name, b.input);
          if (!anyM.parent_tool_use_id) { const i = b.input || {}; this.lastToolDesc = `${b.name}: ${String(i.description || i.command || i.prompt || i.file_path || i.url || "").replace(/\s+/g, " ")}`.slice(0, 120); }
          this.emit({ t: "tool_use", id: b.id, name: b.name, input: b.input });
        }
        break;
      }
      case "user": {
        // tool_result blocks come back as a user message
        const c = anyM.message?.content;
        if (Array.isArray(c)) for (const b of c) if (b?.type === "tool_result") { if (this.askToolUseIds.has(b.tool_use_id)) continue; this.emit({ t: "tool_result", id: b.tool_use_id, content: stripImageData(b.content), isError: !!b.is_error }); }
        if (!anyM.parent_tool_use_id && Array.isArray(c) && c.some((b: any) => b?.type === "tool_result") && this.phase === "tool") this.setPhase("waiting"); // results are in; the model is being called again
        // A loaded skill is injected as a user text message ("Base directory for this skill: ...");
        // surface it as a compact card instead of dumping the whole skill file into the thread.
        const sk = skillLoadName(textOfContent(c));
        if (sk) this.emit({ t: "notice", kind: "skill", text: sk });
        break;
      }
      // claude.ai subscription rate-limit signal. A 'rejected' status means this turn was blocked
      // because the shared 5h/7d limit is exhausted; remember it so the turn auto-resumes at reset.
      case "rate_limit_event": {
        const info = anyM.rate_limit_info || {};
        if (info.status === "rejected") {
          const resumeAt = this.resetAtFrom(info);
          if (resumeAt) this.pendingRateLimit = { resumeAt, type: info.rateLimitType };
          this.setPhase("limited");
        }
        break;
      }
      case "result": {
        // A result ends the turn, full stop. Do NOT try to count submitted turns and stay busy for
        // the outstanding ones: a message sent mid-turn is folded by the SDK into the RUNNING turn
        // rather than starting a new one, so two sends come back as one result and any such counter
        // never drains. It pinned two conversations "in progress" for over an hour. A mid-turn
        // message surviving the idle announcement is the CLIENT's job (see trailingUnsent), because
        // only the client knows what it has not seen echoed back yet.
        if (this.titleScan) this.flushTitle();
        this.liveUsage = []; // in the transcript now
        this.setPhase("idle");
        this.apiErrors = 0; // per-turn counter
        void this.applyPendingModel(); // a model change picked mid-turn takes effect now the turn is done
        void this.applyEffort();
        tlog("done", { conv: this.id, subtype: anyM.subtype, ms: anyM.duration_ms || 0, listeners: this.subs.size });
        this.armRateLimitedResume(); // if this turn was rejected by the limit, queue an auto-resume
        const u = anyM.usage || {};
        const input = u.input_tokens || 0;
        const cacheCreate = u.cache_creation_input_tokens || 0, cacheRead = u.cache_read_input_tokens || 0;
        const thinking = u.output_tokens_details?.thinking_tokens || 0; // exact reasoning tokens (subset of output)
        // tokens read to answer (mostly cached history). A provider that counts a turn's calls together
        // says what the context holds on its own (`context`).
        const context = anyM.context?.used || input + cacheCreate + cacheRead;
        if (anyM.context?.max) this.ctxMax = anyM.context.max;
        // Output SINCE THE LAST IDLE across every model (main loop + subagents), via the cumulative
        // modelUsage delta — so a run with tool/subagent work isn't undercounted by the main-loop-only
        // usage field. Falls back to the per-turn output when modelUsage is absent.
        const mu = anyM.modelUsage || {};
        let cOut = 0, cIn = 0, cCr = 0, cCc = 0;
        for (const k in mu) { const v = mu[k] || {}; cOut += v.outputTokens || 0; cIn += v.inputTokens || 0; cCr += v.cacheReadInputTokens || 0; cCc += v.cacheCreationInputTokens || 0; }
        const output = Object.keys(mu).length ? Math.max(0, cOut - this.cumModel.out) : (u.output_tokens || 0);
        this.cumModel = { out: cOut, in: cIn, cr: cCr, cc: cCc };
        const usage: TurnUsage = { input, output, thinking, cacheCreate, cacheRead, context, total: context + output, costUsd: anyM.total_cost_usd || 0, durationMs: anyM.duration_ms || 0 };
        this.lastUsage = usage;
        // the engine has the copied turns once a turn succeeded; a failed one sends them again
        if (this.carried) { if (anyM.subtype === "success") setDelivered(this.id, true); else this.carried = false; }
        this.emit({ t: "result", subtype: anyM.subtype, sessionId: anyM.session_id || this.id, costUsd: usage.costUsd, usage, ...(typeof anyM.errors?.[0] === "string" ? { error: anyM.errors[0] } : {}) });
        this.open.clear(); // the turn is over: every block is in the transcript
        if (context > 0) this.emit({ t: "context", used: context, ...(this.ctxMax ? { max: this.ctxMax } : {}) });
        break;
      }
    }
  }
}
// #endregion

// #region registry (one owner: ChatRegistry in chat-registry.ts)
const registry = new ChatRegistry<Conversation>();

// Open (or reattach to) a conversation. For a brand-new chat pass resume=undefined and
// a `first` turn to run(); we return the temp key immediately and the real session id
// arrives on the init event. For an existing chat pass its session id as both key+resume.
export function getOrCreate(key: string | null, opts: ConvOpts): Conversation {
  // A new chat gets its real id now (the SDK runs under it, see run()), so /app/api/start returns
  // the id every later send uses. Before 2026-11-06 it got a temp "new-" id and the client learned
  // the real one only from the stream's init event; a stream that missed init left the app on the
  // temp id and every follow-up started another new chat.
  const { conv: c, created } = registry.getOrCreate(key, (id) => new Conversation(id, opts));
  if (!created) return c;
  // once the SDK assigns a real session id, register the conversation under it too
  const unsub = c.onEvent((e) => {
    if (e.t === "init" && e.sessionId) registry.alias(e.sessionId, c);
    if (e.t === "closed") setTimeout(() => reapIfIdle(c), 60_000);
  });
  void unsub;
  return c;
}

export function get(key: string): Conversation | undefined { return registry.get(key); }
// Every chat that is open here, oldest first (the chat registry, chats.ts).
export function openChats(): Conversation[] { return registry.all().filter((c) => !c.isClosed()); }
// Chats started here whose first message is known: the list shows one from the moment it is sent,
// before its transcript exists or has a title.
export function startedChats(): { id: string; text: string; cwd: string; at: number }[] {
  return registry.all().filter((c) => c.firstText && !c.isClosed()).map((c) => ({ id: c.id, text: c.firstText!, cwd: c.cwd, at: c.startedAt }));
}
// Stop a conversation and forget it, so the next open builds a fresh one (new epoch) from the
// transcript. Used before the transcript is cut (delete-from-here): the old process must not write
// to it again, and clients holding the old log must reload rather than resume into it.
export function discard(key: string): void {
  registry.discard(key);
}

// A conversation can also be driven from a TERMINAL tab by the CLI, which this process knows nothing
// about — it only tracks its own /app conversations. Those CLI sessions publish their own state to
// ~/.claude/sessions/<pid>.json ({sessionId, status:"busy"|"idle", entrypoint}), and without reading it
// the sidebar had no idea they were working: a tmux session churning through tool calls advanced its
// transcript mtime, fell through to the unread test, and showed an unread dot instead of "thinking".
// (Measured: three busy worktree tabs reported status "busy" here while /app reported nothing at all
// for two of them and busy=false for the third.)
export type { LiveStatus } from "./app-sessions.ts";
const SESSIONS_DIR = join(homedir(), ".claude", "sessions");
let sessCache: { at: number; map: Record<string, LiveStatus> } = { at: 0, map: {} };
function cliSessionStatuses(): Record<string, LiveStatus> {
  // The client polls every 4s; a 2s cache keeps that to one directory scan per poll at most.
  if (Date.now() - sessCache.at < 2000) return sessCache.map;
  const map: Record<string, LiveStatus> = {};
  try {
    for (const f of readdirSync(SESSIONS_DIR)) {
      if (!f.endsWith(".json")) continue;
      let o: any;
      try { o = JSON.parse(readFileSync(join(SESSIONS_DIR, f), "utf8")); } catch { continue }
      const sid = typeof o?.sessionId === "string" ? o.sessionId : null;
      if (!sid || !o.pid) continue;
      // ONLY genuine terminal sessions. This registry also holds an entry per SDK conversation
      // (entrypoint "sdk-ts") — including this app's own — so without the filter every conversation
      // was flagged terminal and every status dot would have turned violet. A real terminal tab is
      // entrypoint "cli" and carries a tmux pane reference.
      if (o.entrypoint !== "cli") continue;
      // A crashed session leaves its last state on disk forever, so only trust the same live process
      // (pid alive AND its start time matches; see sameProcess).
      if (!sameProcess(o.pid, o.procStart)) continue;
      const busy = o.status === "busy" || o.status === "thinking";
      // `waiting` from this registry is DELIBERATELY IGNORED. The hook writes it on a notification
      // and nothing reliably clears it, so it goes stale: a tab was reported waiting for 34 minutes
      // with nothing actually waiting, which is a worse signal than none — it sends you to a
      // terminal to answer a question that is not there. Only `busy` is trusted, and `terminal`
      // marks the row as terminal-driven so the UI can colour it as such.
      const prev = map[sid];
      map[sid] = { busy: busy || !!prev?.busy, waiting: false, terminal: true };
    }
  } catch { /* no registry on this box */ }
  sessCache = { at: Date.now(), map };
  return map;
}

// Chats a restart right now would cut off: mid-turn (or parked on a question, whose answer would be
// lost), or idle but holding background work. restart-wake.ts records these on SIGTERM.
export function wakeSnapshot(): { convId: string; interrupted: boolean; holds: boolean; work: string[]; cwd: string; held?: { text: string; cid?: string }[] }[] {
  const out: ReturnType<typeof wakeSnapshot> = [];
  for (const c of registry.all()) {
    if (c.isClosed()) continue;
    const interrupted = c.midTurn || c.statusInfo().waiting;
    const holds = c.holdsWork();
    const held = c.heldMessages();
    if (interrupted || holds) out.push({ convId: c.id, interrupted, holds, work: c.workSummary(), cwd: c.cwd, ...(held.length ? { held } : {}) });
  }
  return out;
}

// Every conversation with a running query, newest first: the MCP sign-in and the needs-auth dot work
// from any of them, since a sign-in is stored once for all chats.
export function runningConversations(): Conversation[] {
  return registry.all().filter((c) => !!(c as any).q).reverse();
}

// Live status for every in-memory conversation, keyed by session id (for the list indicators),
// merged with the CLI session registry so terminal-driven conversations are not reported idle.
export function liveStatuses(): Record<string, LiveStatus> {
  const out: Record<string, LiveStatus> = { ...cliSessionStatuses() };
  for (const c of registry.all()) {
    const mine = c.statusInfo();
    const cli = out[c.id];
    // OR them: this process is authoritative for its own turn, but a CLI tab on the same session id
    // can be mid-tool while we have nothing running.
    out[c.id] = mergeStatus(mine, cli);
  }
  return out;
}

// Same set as liveStatuses, plus the activity counter, for the status-push coalescer. Kept separate
// so the existing /app/api/statuses shape (consumed by the client list indicators) does not change.
export function liveActivity(): { id: string; busy: boolean; waiting: boolean; activitySeq: number }[] {
  const out: { id: string; busy: boolean; waiting: boolean; activitySeq: number }[] = [];
  for (const c of registry.all()) {
    const s = c.statusInfo();
    out.push({ id: c.id, busy: s.busy, waiting: s.waiting, activitySeq: c.activitySeq });
  }
  return out;
}

export function reapIfIdle(c: Conversation) {
  // One reopened since its "closed" stays, and so does one whose run only ended: dropped, it keeps its
  // process and the next message makes a second object with a second one. The sweeper closes it later.
  registry.reapIfIdle(c);
}

// Idle sweeper: close conversations no client has watched for a while.
setInterval(() => {
  const now = Date.now();
  let reaped = 0;
  for (const c of registry.all()) {
    // A closed conversation is finished with: once no client is attached, drop it from the map so
    // its event log (up to 5000 events, tool results and pasted images included) can be collected.
    // The one-shot reapIfIdle 60 s after close() gives up if a stream is still attached at that
    // moment, and until 2026-10-04 nothing ever retried, so every such chat stayed resident for the
    // life of the process. That retention is the best candidate for the sidecar reaching 64 GB
    // (13 GB resident + 51 GB swapped) and taking the whole box down that day.
    if (c.isClosed()) { if (registry.reapIfIdle(c)) reaped++; continue; }
    // Never collect a conversation that is still working, or one parked on an unanswered question:
    // close() kills the SDK query and answers pending asks with "(the user did not answer)", which
    // would throw away a real turn just because the phone dropped its stream.
    const s = c.statusInfo();
    if (s.busy || s.waiting || c.holdsWork()) continue;
    // watchedWithin, not hasSubscribers: the sweep once landed in the ~3 s gap between a tab's
    // stream expiring and reconnecting, closed a chat that was open on screen, and the next
    // morning's messages were dropped (3b4a0dc1, 2026-09-25 17:26).
    if (!c.watchedWithin(10 * 60_000) && now - c.lastActivity > 30 * 60_000) c.close();
  }
  // Memory telemetry, one journal line per sweep. Reading this over hours is how a slow leak gets
  // attributed: rss climbing with a flat heap is native (Bun/SDK buffers), a climbing heap with a
  // climbing conv count is retained conversations, a climbing heap with a flat count is elsewhere.
  const m = process.memoryUsage();
  const mb = (n: number) => Math.round(n / 1048576);
  console.log(`[mem] rss=${mb(m.rss)}M heap=${mb(m.heapUsed)}/${mb(m.heapTotal)}M ext=${mb(m.external)}M convs=${registry.all().length} keys=${registry.keyCount()} reaped=${reaped} replayCache=${replayCache.size}/${Math.round(replayCacheBytes / 1048576)}M`);
}, 5 * 60_000);
// #endregion

// #region historical transcript -> the same AppEvent stream (for opening a past chat)
// Parsed-events cache, keyed on the file's size+mtime. replayTranscript() used to read and parse the
// whole .jsonl on every call, and it is called on a timer: the service worker refetches up to 8
// conversations on every status push (15 s while anything is working, sw.js:202) and the app prewarms
// 12 on load. Two 30-40 MB transcripts in that set cost about half a GB of short-lived allocation per
// push, and Bun's allocator kept the pages: measured 2026-10-04, rss 1.3 GB (peak 2.3 GB) five
// minutes after a restart with a 17 MB JS heap, and 64 GB after a week, which took the box down.
// An unchanged transcript is now parsed once. Bounded by source bytes, LRU beyond that; files over
// the per-file cap are parsed on demand and not kept.
// 2026-11-12: a 220 MB coc-bot transcript (86 MB of it base64 screenshots) was over the per-file cap,
// so every poll re-parsed it whole. Concurrent parses took the service past its 12 GB MemoryMax and
// the OOM killer restarted it four times in 45 minutes. Three changes: image data is dropped at parse
// time (the app renders only text blocks of a tool result, so it never showed them), the cache counts
// the bytes it actually keeps (file size minus dropped image data), and concurrent calls for the same
// file share one parse instead of each running their own.
const REPLAY_CACHE_MAX_FILE = 256 * 1048576;
const REPLAY_CACHE_MAX_TOTAL = 320 * 1048576;
const replayInflight = new Map<string, Promise<{ events: AppEvent[]; kept: number }>>();
const replayCache = new Map<string, { size: number; mtimeMs: number; events: AppEvent[]; kept: number }>();
let replayCacheBytes = 0;
function replayCacheRemember(path: string, size: number, mtimeMs: number, events: AppEvent[], kept: number) {
  if (kept > REPLAY_CACHE_MAX_FILE) return;
  const prev = replayCache.get(path);
  if (prev) { replayCache.delete(path); replayCacheBytes -= prev.kept; }
  replayCache.set(path, { size, mtimeMs, events, kept });
  replayCacheBytes += kept;
  for (const [k, v] of replayCache) {
    if (replayCacheBytes <= REPLAY_CACHE_MAX_TOTAL) break;
    replayCache.delete(k); replayCacheBytes -= v.kept;
  }
}

// Image blocks keep their type and media_type, lose the base64 payload. Nested arrays (a tool result
// holding text + image blocks) are walked one level, which is the only shape the CLI writes.
function stripImageData(content: any): any {
  if (!Array.isArray(content)) return content;
  let changed = false;
  const out = content.map((b: any) => {
    if (b?.type === "image" && b.source && typeof b.source.data === "string") {
      changed = true;
      return { type: "image", source: { type: b.source.type, media_type: b.source.media_type } };
    }
    return b;
  });
  return changed ? out : content;
}

// Parses a session .jsonl into the normalized events the front-end already renders. Callers get
// their own array (the conversation route rewrites the trailing model event in place).
// A user message's id: the client's cid when it is a UUID (the app makes one per message), so the
// bubble, the live event and the transcript entry (Claude Code keeps a uuid it is handed) all carry
// the same value. Anything else (an old client, a server-originated turn) gets a fresh one, which the
// live user event carries to every client.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function messageId(cid?: string): string { return cid && UUID_RE.test(cid) ? cid.toLowerCase() : crypto.randomUUID(); }

export async function replayTranscript(path: string): Promise<AppEvent[]> {
  let size = -1, mtimeMs = -1;
  try { const st = statSync(path); size = st.size; mtimeMs = st.mtimeMs; } catch {}
  const hit = replayCache.get(path);
  if (hit && hit.size === size && hit.mtimeMs === mtimeMs) {
    replayCache.delete(path); replayCache.set(path, hit); // LRU touch
    return hit.events.slice();
  }
  const key = `${path}\0${size}\0${mtimeMs}`;
  let p = replayInflight.get(key);
  if (!p) {
    p = (async () => {
      const stats = { chars: 0 };
      const events = await parseTranscript(path, stats);
      return { events, kept: stats.chars };
    })().finally(() => replayInflight.delete(key));
    replayInflight.set(key, p);
  }
  const { events: out, kept } = await p;
  // An empty result from a non-empty file is a failed or racing read, not a parse: do not pin it.
  if (size >= 0 && (out.length > 0 || size === 0)) replayCacheRemember(path, size, mtimeMs, out, kept);
  return out.slice();
}

async function parseTranscript(path: string, stats: { chars: number } = { chars: 0 }): Promise<AppEvent[]> {
  const out: AppEvent[] = [];
  const askToolIds = new Set<string>(); // tool_use ids of ask_user calls -> render as ask cards, not raw tool cards
  const widgetToolIds = new Set<string>(); // tool_use ids of show_widget calls -> render as widget cards
  // Per-turn accumulators so the reloaded footer matches the live one: a turn can span several
  // assistant API responses (text -> tool -> text -> ...), each with its own usage. The live path
  // reports the run-total (modelUsage delta); on replay we sum output/thinking across the turn and
  // take context from the last response. Reset at each user/compact boundary. turnStartTs powers a
  // real "Worked for" from transcript timestamps (live has duration_ms; replay doesn't).
  let turnOut = 0, turnThink = 0, turnStartTs = 0, apiErrors = 0;
  const rowState: RowState = { stamped: false }; // set once a human-stamped row is seen (user-rows.ts)
  let lastModel = ""; // the model of the last real assistant message: what the selector should show for a cold conversation
  const chat = basename(path, ".jsonl"); // whose quotes a row may show
  const notice = (txt: string, v: { text: string; full?: string }): AppEvent => {
    const q = leadingQuotes(txt.trim(), chat);
    return { t: "notice", kind: "info", ...(q.quotes.length ? chatNotice(txt.trim(), chat) : { text: v.text, ...(v.full ? { full: v.full } : {}) }) };
  };
  let lines: string[];
  try { const r = await transcriptLines(path); lines = r.lines; stats.chars = r.chars; } catch { return out; }
  // The CLI does not append in time order. A batch of retried api_error records is written AFTER the
  // assistant message reporting the eventual failure, so file order replayed "API Error: 529
  // Overloaded" ABOVE the retries that led to it. Pull only those rows out and merge them back by
  // timestamp. A general sort is NOT safe here: measured over the real transcripts, seven rendered
  // records sit more than five seconds out of place and all of them are `user` rows, two by 26 and
  // 14 hours, so sorting would relocate whole turns to the top of the thread. Nothing else moves.
  const rows: any[] = [];
  const retries: { o: any; ts: number }[] = [];
  for (const line of lines) {
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === "system" && o.subtype === "api_error") {
      const t = o.timestamp ? Date.parse(o.timestamp) : NaN;
      retries.push({ o, ts: isFinite(t) ? t : -Infinity });
      continue;
    }
    rows.push(o);
  }
  retries.sort((a, b) => a.ts - b.ts);
  let ri = 0, seenTs = -Infinity;
  const flushRetries = (until: number) => {
    while (ri < retries.length && retries[ri].ts <= until) {
      apiErrors++;
      if (apiErrors === 1 || apiErrors % 5 === 0) out.push({ t: "notice", kind: "info", ...apiErrorNotice(retries[ri].o.error, apiErrors) });
      ri++;
    }
  };
  for (const o of rows) {
    // Carry the last known time forward: plenty of rows (attachments, snapshots, latches) have no
    // timestamp at all, and treating those as "now" flushed every later turn's retries into this one.
    const rowTs = o.timestamp ? Date.parse(o.timestamp) : NaN;
    if (isFinite(rowTs)) seenTs = rowTs;
    const at = isFinite(rowTs) ? { at: rowTs } : {};
    flushRetries(seenTs); // everything that failed before this record
    const msg = o.message;
    if (o.type === "user" && msg) {
      // The compaction summary is a synthesized user message (isCompactSummary) carrying the whole
      // "This session is being continued…" recap. It's context, not a turn to show: the
      // compact_boundary below already renders the "Compacted" divider card, so skip the summary.
      if (o.isCompactSummary) continue;
      const c = msg.content;
      if (Array.isArray(c)) {
        const toolResults = c.filter((b: any) => b?.type === "tool_result");
        if (toolResults.length) {
          for (const b of toolResults) {
            if (askToolIds.has(b.tool_use_id)) out.push({ t: "ask_done", askId: b.tool_use_id, answer: textOfContent(b.content) }); // the answer to an ask_user
            else if (widgetToolIds.has(b.tool_use_id)) out.push({ t: "widget_done", widgetId: b.tool_use_id, result: widgetResultOf(textOfContent(b.content)) });
            else out.push({ t: "tool_result", id: b.tool_use_id, content: stripImageData(b.content), isError: !!b.is_error });
          }
          continue;
        }
      }
      const txt = textOfContent(c).replace(HIDDEN_STRIP, ""); // hide the appended voice-mode directive
      const sk = skillLoadName(txt);
      if (sk) { out.push({ t: "notice", kind: "skill", text: sk }); continue; } // loaded skill -> compact card, not the raw file
      if (o.isMeta && RESUME_PROMPT_RE.test(txt.trim())) { out.push({ t: "notice", kind: "info", ...noticeBody("Resumed after a service restart. The interrupted turn was picked up automatically.", txt) }); continue; }
      const v = classifyUserRow(txt, o.origin, !!o.isMeta, rowState);
      if (v.kind === "notice") out.push(notice(txt, v));
      else if (v.kind === "user") {
        // New user turn -> reset the per-turn token/duration accumulators.
        turnOut = 0; turnThink = 0; apiErrors = 0; turnStartTs = o.timestamp ? Date.parse(o.timestamp) || 0 : 0;
        out.push({ t: "user", text: txt, ...at, ...(o.uuid ? { uuid: String(o.uuid) } : {}) }); // uuid: edit/delete target this exact entry
      }
    } else if (o.type === "assistant" && msg) {
      // Same synthetic session-limit message as the live path. Replaying its text put "You've hit
      // your session limit" in the thread as though Claude had written it, which is why a reloaded
      // conversation disagreed with the one that was open when the limit hit.
      if (msg.model === "<synthetic>") {
        const t = textOfContent(msg.content);
        if (o.limit?.resetsAt > 0) { out.push({ t: "notice", kind: "info", text: limitNoticeText(Number(o.limit.resetsAt), rowTs) }); continue; } // a provider's
        if (SESSION_LIMIT_RE.test(t)) {
          const at = sessionLimitResetAt(t, o.timestamp ? Date.parse(o.timestamp) || Date.now() : Date.now());
          out.push({ t: "notice", kind: "info", text: limitNoticeText(at) });
          continue;
        }
        // Any other synthetic text is not Claude's words either: one grey line, never a reply.
        if (t.trim()) { out.push({ t: "notice", kind: "info", ...(API_ERROR_RE.test(t.trim()) ? { text: t.trim() } : noticeOf(t)) }); continue; }
      }
      if (msg.model && msg.model !== "<synthetic>") lastModel = String(msg.model);
      const blocks = (msg.content as any[]) || [];
      for (let bi = 0; bi < blocks.length; bi++) {
        const b = blocks[bi];
        const bid = `${o.uuid || msg.id || "r"}:${bi}`; // same shape as the live <message id>:<index>
        if (b?.type === "text") out.push({ t: "text", text: String(b.text || "").replace(TITLE_TAG, ""), bid, ...at }); // drop the hidden <title> the first reply carries
        else if (b?.type === "thinking") out.push({ t: "thinking", text: b.thinking || "", bid, ...at });
        else if (b?.type === "tool_use" && b.name === "mcp__app-ui__ask_user") {
          // reconstruct the ask card from the tool input (askId = tool_use id); a matching
          // tool_result later becomes its ask_done. Avoids a raw, resultless tool card.
          const inp: any = b.input || {};
          askToolIds.add(b.id);
          out.push({ t: "ask", askId: b.id, question: String(inp.question || ""), options: Array.isArray(inp.options) ? inp.options : [], multiSelect: !!inp.multiSelect, allowText: !!inp.allowText });
        } else if (b?.type === "tool_use" && b.name === "mcp__app-ui__show_widget") {
          const inp: any = b.input || {};
          widgetToolIds.add(b.id);
          out.push({ t: "widget", widgetId: b.id, plugin: String(inp.plugin || ""), widget: String(inp.widget || ""), props: inp.props && typeof inp.props === "object" ? inp.props : {}, ...(inp.title ? { title: String(inp.title) } : {}) });
        } else if (b?.type === "tool_use") out.push({ t: "tool_use", id: b.id, name: b.name, input: b.input });
      }
      // Stamp the turn's token usage from the transcript so historical turns show the same footer as
      // live ones (last usage before the next user turn wins, i.e. the turn total).
      const u = msg.usage ?? o.copiedUsage; // copiedUsage: a row a provider copied into an edited chat, counted in its first file
      if (u && (u.output_tokens || u.input_tokens)) {
        const input = u.input_tokens || 0;
        const cacheCreate = u.cache_creation_input_tokens || 0, cacheRead = u.cache_read_input_tokens || 0;
        turnOut += u.output_tokens || 0; // run-total output since this turn's user message
        turnThink += u.output_tokens_details?.thinking_tokens || 0;
        const context = input + cacheCreate + cacheRead; // last response of the turn wins -> full context read
        const ts = o.timestamp ? Date.parse(o.timestamp) || 0 : 0;
        const durationMs = turnStartTs && ts > turnStartTs ? ts - turnStartTs : 0;
        // output/thinking = cumulative turn totals so the footer matches what was shown live.
        out.push({ t: "result", subtype: "success", sessionId: "", costUsd: 0, usage: { input, output: turnOut, thinking: turnThink, cacheCreate, cacheRead, context, total: context + turnOut, costUsd: 0, durationMs } });
      }
    } else if (o.type === "attachment" && o.attachment?.type === "queued_command") {
      // A message sent while a turn was running. The CLI does not write it as a user row: it is an
      // attachment injected into the running turn at this point, so it rendered nowhere on reload.
      // Not a turn boundary (the accumulators keep running) and not an edit target, hence midTurn.
      const a = o.attachment;
      const txt = textOfContent(a.prompt).replace(HIDDEN_STRIP, "");
      // A wake or [auto] turn that landed mid-turn arrives here, not as a user row.
      const v = classifyUserRow(txt, a.origin ?? o.origin, !!(a.isMeta ?? o.isMeta), rowState);
      if (v.kind === "notice") out.push(notice(txt, v));
      else if (v.kind === "user") out.push({ t: "user", text: txt, ...at, midTurn: true, ...(a.source_uuid ? { uuid: String(a.source_uuid) } : {}) });
    } else if (o.type === "system" && hookBlockNotice(o)) {
      // The blocked message first, then why. A grey line, not a bubble: the block record carries no
      // origin stamp, so nothing on disk proves a person typed it (user-rows.ts).
      const txt = hookBlockedPrompt(o);
      if (txt && !txt.startsWith("<")) out.push({ t: "notice", kind: "info", ...noticeOf(txt) });
      out.push({ t: "notice", kind: "error", ...hookBlockBody(o) });
    } else if (o.type === "system" && o.subtype === "task_notification" && o.tool_use_id) {
      out.push({ t: "agent_done", id: String(o.tool_use_id), status: o.status || "completed", summary: o.summary ? String(o.summary).slice(0, 400) : undefined });
    } else if (o.type === "system" && o.subtype === "compact_boundary") {
      turnOut = 0; turnThink = 0; turnStartTs = 0; // compaction is a fresh turn boundary
      const md = compactMeta(o); // transcript spells it compactMetadata/camelCase, the live SDK compact_metadata/snake_case
      out.push({ t: "compact", trigger: md.trigger, preTokens: md.preTokens, postTokens: md.postTokens, durationMs: md.durationMs });
    }
  }
  flushRetries(Infinity); // a turn still retrying when the transcript ends has no later record to sit before
  if (lastModel) out.push({ t: "model", model: lastModel });
  return out;
}

// #endregion

// #region subscription usage (claude.ai subscription rate-limit windows — the data behind `/usage`)
// A single long-lived control query, opened lazily, purely to call the SDK usage API. It never
// sends a turn (no tokens spent) and runs in a /tmp cwd whose `-tmp-*` project the conversation
// list already excludes, so it never pollutes the sidebar. getSubscriptionUsage() is non-blocking:
// it returns the cached snapshot immediately and refreshes it in the background when stale.
export interface SubscriptionWindow { utilization: number | null; resetsAt: string | null }
export interface ModelScopedWindow { displayName: string; utilization: number | null; resetsAt: string | null }
export interface SubscriptionUsage {
  available: boolean; subscription: string | null;
  fiveHour: SubscriptionWindow | null; sevenDay: SubscriptionWindow | null;
  // Additional windows the SDK exposes; captured so the collector can log them all. Present only
  // when the account carries them, hence nullable/optional.
  sevenDayOauthApps: SubscriptionWindow | null; sevenDayOpus: SubscriptionWindow | null; sevenDaySonnet: SubscriptionWindow | null;
  modelScoped: ModelScopedWindow[]; // per-model weekly windows, labelled (e.g. "Fable")
  fetchedAt: number;
  error?: string; // short reason the last year-token read failed (the reading shown is then the last good one, or unavailable)
}

const SUB_CWD = "/tmp/ct-usage"; // -tmp-ct-usage project -> excluded from the conversation list
const SUB_TTL = 90_000; // a rate-limit window moves slowly; 90s is plenty fresh
let ctrlQuery: any = null;
let ctrlReady: Promise<void> | null = null;
let subCache: SubscriptionUsage | null = null;
let subRefreshing = false;

// The limits shown are those of the personal Max subscription the guests, the coach and stonkbot
// draw on, not whatever account the box's CLI login is (Filip signed it in to his work account on
// 2026-10-08 and the bars jumped to that account). The guests' setup token is inference-only and
// cannot read usage, so the personal account has its own full login in a separate config dir
// (`CLAUDE_CONFIG_DIR=~/.claude-usage claude`, done by hand once). No login there -> the box login.
const SUB_CONFIG_DIR = process.env.CT_USAGE_CONFIG_DIR || "/home/filip/.claude-usage";

function startControlQuery() {
  try { mkdirSync(SUB_CWD, { recursive: true }); } catch { /* */ }
  let release = () => {};
  const gen = (async function* (): AsyncGenerator<SDKUserMessage> { await new Promise<void>((r) => { release = r; }); })();
  // applyPlanEnv puts the active plan's token in process.env, and an env token overrides the config
  // dir login. A setup token cannot read usage, so it must never reach this query (2026-11-28 12:24:
  // the host switched to a connected plan and the shared limits read "unavailable" for 22 h).
  const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: undefined, CT_PLAN: undefined };
  if (existsSync(join(SUB_CONFIG_DIR, ".credentials.json"))) env.CLAUDE_CONFIG_DIR = SUB_CONFIG_DIR;
  const q: any = query({ prompt: gen, options: { cwd: SUB_CWD, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, env } });
  ctrlQuery = q;
  ctrlReady = new Promise<void>((resolve) => {
    (async () => {
      try { for await (const m of q) { if ((m as any)?.type === "system" && (m as any)?.subtype === "init") resolve(); } }
      catch { /* control query died */ }
      finally { if (ctrlQuery === q) { ctrlQuery = null; ctrlReady = null; } release(); resolve(); }
    })();
  });
}

// Only the rate limits are read here. Without skipBehaviors the CLI also scans the local transcripts on every poll.
function parseUsage(u: any): SubscriptionUsage {
  const rl = u?.rate_limits || {};
  const win = (w: any): SubscriptionWindow | null => (w ? { utilization: typeof w.utilization === "number" ? w.utilization : null, resetsAt: w.resets_at || null } : null);
  const modelScoped: ModelScopedWindow[] = Array.isArray(rl.model_scoped)
    ? rl.model_scoped.map((m: any) => ({ displayName: String(m?.display_name || ""), utilization: typeof m?.utilization === "number" ? m.utilization : null, resetsAt: m?.resets_at || null }))
    : [];
  return {
    available: !!u?.rate_limits_available, subscription: u?.subscription_type || null,
    fiveHour: win(rl.five_hour), sevenDay: win(rl.seven_day),
    sevenDayOauthApps: win(rl.seven_day_oauth_apps), sevenDayOpus: win(rl.seven_day_opus), sevenDaySonnet: win(rl.seven_day_sonnet),
    modelScoped, fetchedAt: Date.now(),
  };
}

// The plan type the usage reply lacks: read from the usage login's credentials.
function usageSubscription(): string | null {
  try { const t = JSON.parse(readFileSync(join(SUB_CONFIG_DIR, ".credentials.json"), "utf8"))?.claudeAiOauth?.subscriptionType; return typeof t === "string" && t ? t : null; } catch { return null; }
}
function closeControlQuery(): void {
  const q = ctrlQuery; ctrlQuery = null; ctrlReady = null;
  try { q?.close?.(); } catch { /* gone */ }
}

async function refreshSubscriptionUsage(): Promise<void> {
  if (subRefreshing) return;
  subRefreshing = true;
  try {
    // A 365-day user:profile token (bin/ct-usage-token) reads usage over HTTP: no control query, no login to renew.
    const token = readSharedToken();
    if (usageSource(token) === "token") {
      closeControlQuery();
      try { subCache = await fetchSharedUsage(token!.access_token, subCache?.subscription ?? usageSubscription()); }
      catch (e) {
        const reason = (e as Error).message;
        console.error(`[usage] shared limits: ${reason}`);
        subCache = subCache?.available ? { ...subCache, error: reason } : { available: false, subscription: null, fiveHour: null, sevenDay: null, sevenDayOauthApps: null, sevenDayOpus: null, sevenDaySonnet: null, modelScoped: [], fetchedAt: Date.now(), error: reason };
      }
      return;
    }
    // The process keeps the token it started with: renew a token near expiry, then restart it.
    if (loginExpiresSoon(SUB_CONFIG_DIR)) { await renewLogin(SUB_CONFIG_DIR); closeControlQuery(); }
    if (!ctrlQuery) startControlQuery();
    await Promise.race([ctrlReady, new Promise((r) => setTimeout(r, 8000))]);
    if (!ctrlQuery) return;
    const u = parseUsage(await ctrlQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
    if (!u.available) {
      // An expired in-memory token reads as unavailable, not as an error: renew and restart next tick.
      console.error("[usage] shared limits unavailable; renewing login and restarting the control query");
      await renewLogin(SUB_CONFIG_DIR); closeControlQuery();
      if (subCache?.available) return; // keep the last good reading until the restart lands
    }
    subCache = u;
  } catch { /* keep the last snapshot */ }
  finally { subRefreshing = false; }
}

// Per connected plan: its own control query on that plan's full-login config dir (an env token
// cannot read usage), one per plan id, cached per plan. The CLI refreshes the login's token as a
// side effect of the call, so polling also keeps planToken() fresh.
const planCtl = new Map<string, any>();
async function fetchPlanUsage(id: string): Promise<SubscriptionUsage | null> {
  if (!isLoginPlan(id)) return null;
  try { mkdirSync(SUB_CWD, { recursive: true }); } catch { /* */ }
  const dir = loginDir(homedir(), id);
  const closePlanCtl = () => { const old = planCtl.get(id); planCtl.delete(id); try { old?.close?.(); } catch { /* gone */ } };
  if (loginExpiresSoon(dir)) { await renewLogin(dir); closePlanCtl(); }
  let q = planCtl.get(id);
  if (!q) {
    let release = () => {};
    const gen = (async function* (): AsyncGenerator<SDKUserMessage> { await new Promise<void>((r) => { release = r; }); })();
    const env = { ...process.env, CLAUDE_CONFIG_DIR: loginDir(homedir(), id), CLAUDE_CODE_OAUTH_TOKEN: undefined, CT_PLAN: undefined };
    q = query({ prompt: gen, options: { cwd: SUB_CWD, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, env } as any });
    planCtl.set(id, q);
    const ready = new Promise<void>((resolve) => {
      (async () => {
        try { for await (const m of q) { if ((m as any)?.type === "system" && (m as any)?.subtype === "init") resolve(); } }
        catch { /* control query died */ }
        finally { if (planCtl.get(id) === q) planCtl.delete(id); release(); resolve(); }
      })();
    });
    await Promise.race([ready, new Promise((r) => setTimeout(r, 8000))]);
  }
  const u = parseUsage(await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
  if (!u.available) { console.error("[usage] plan limits unavailable; renewing login and restarting:", id); await renewLogin(dir); closePlanCtl(); }
  return u.available ? u : null;
}
const planUsageCache = makeUsageCache<SubscriptionUsage>(fetchPlanUsage, SUB_TTL);
// The connected plan's own limits, non-blocking (null until the first fetch lands).
export const getPlanUsage = (id: string): SubscriptionUsage | null => planUsageCache.get(id);
export const planUsageRefreshing = (id: string): boolean => planUsageCache.refreshing(id);
export const peekPlanUsage = (id: string): SubscriptionUsage | null => planUsageCache.peek(id); // never asks for a new one
export function dropPlanUsage(id: string): void {
  planUsageCache.drop(id);
  const q = planCtl.get(id); planCtl.delete(id);
  try { q?.close?.(); } catch { /* gone */ }
}
// Called on a timer: reads every login plan's usage, which also makes the CLI refresh its token.
export async function refreshLoginPlans(): Promise<void> {
  const soon = await refreshExpiringPlans((id) => planUsageCache.refresh(id)); // expiring first
  for (const p of readPlans()) if (isLoginPlan(p.id) && !soon.includes(p.id)) await planUsageCache.refresh(p.id);
}

// Non-blocking: returns whatever we have now and kicks a background refresh when the snapshot is
// missing or stale. The first-ever call returns null; the value lands on a subsequent poll.
export function getSubscriptionUsage(): SubscriptionUsage | null {
  if (!subCache || Date.now() - subCache.fetchedAt > SUB_TTL) void refreshSubscriptionUsage();
  return subCache;
}
// #endregion

// Fork points for editing or deleting the user message with this id (the transcript entry's uuid,
// which every message carries on client and server). rewindTo = that entry; forkAt = the last main-
// chain entry before it (null for the first message).
export async function resolveEditPoints(path: string, uuid: string): Promise<{ rewindToUuid: string; forkAtUuid: string | null; promptText: string; dropped: string[] } | null> {
  let lines: string[];
  try { lines = (await transcriptLines(path)).lines; } catch { return null; }
  const entries: { uuid: string; isSidechain: boolean }[] = [];
  let hit = -1, prompt = "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o.uuid) continue;
    if (o.uuid === uuid && o.type === "user" && !o.isSidechain) { hit = entries.length; prompt = textOfContent(o.message?.content).replace(HIDDEN_STRIP, ""); }
    entries.push({ uuid: o.uuid, isSidechain: !!o.isSidechain });
  }
  if (hit < 0) return null;
  let forkAtUuid: string | null = null;
  for (let i = hit - 1; i >= 0; i--) if (!entries[i].isSidechain) { forkAtUuid = entries[i].uuid; break; }
  return { rewindToUuid: uuid, forkAtUuid, promptText: prompt, dropped: entries.slice(hit).map((e) => e.uuid) };
}
