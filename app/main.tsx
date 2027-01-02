// Chat-app front-end. A Claude-app-style UI that drives Claude Code through the
// headless Agent SDK via the /app* routes in app-server.ts. The terminal stays one
// click away (the "Terminal" link -> "/").
import { CLAUDE_ICON } from "../model-icons.ts";
import { HIDDEN_STRIP } from "../user-rows.ts";
import "../bstats-client.js"; // first: patches EventSource/WebSocket/setInterval for battery diagnostics
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { fromBottom, useTrail } from "./trail";
import { marked } from "marked";
import { extractMath } from "./mathrender";
import { VoiceMode, type VoiceBridge, readAloud, stopReadAloud } from "./voice";
import { useDictation } from "./dictation";
import { AskCard } from "./askcard";
import * as offline from "./offline";
import { AssistantContent, ArtifactViewer, FileCard, LightboxHost, openLightbox, registerMountAll, useBackEntry, backSettled, downloadUrl, type Artifact } from "./artifacts";
import { isAgentTool, AgentToolCard, SpawnedWork, registerTranscriptRenderer, isSpawnTabTool, SpawnTabButton, setOpenConversation } from "./agents";
import { toolDisplay } from "./toollabels";
import { extractShopCards, ShopGallery } from "./shopcards";
import { keepSame, kept, same } from "./same";
import { settleHeld } from "./held";
import { chunkStarts, chunkOf, ChunkCache } from "./thread-chunks";
import { isTodoTool, latestTodos, TodoChecklist } from "./todos";
import { ConnectionsModal, useMcpNeedsAuth } from "./connections";
import { WrappedAnnounce } from "./wrapped-announce";
import { UpdateDialog } from "./update-dialog";
import { usePopout, usePopoutContent, popoutKind } from "./popout";
import { BrowserCard, BrowserPanel, GlobeIcon, isBrowserTool, useBrowserReady, type BrowserView } from "./browser-panel";
import { TerminalCard, TerminalIcon, TerminalPanel, isTerminalTool, useTerminalReady, type TerminalView } from "./terminal-panel";
import { unseenUpdate } from "./updates";
import updates from "../public/updates.json";
import { UploadStore, xhrTransport, failLine, blocksReload, type Upload, type HeldSend } from "./uploads";
import { bgHandover } from "./bgfetch";
import { pickRationTrack, type RationTrack, type RationTracks } from "./ration-pick";
import { usageNotesLine } from "./usage-notes";
import usageNotes from "../public/usage-notes.json";
import { promoteStatusThoughts } from "./status-thought";
import { findHitIndex, mergeTitleMatches } from "./search-match";
import { buildConvTree, leadWorker, workersOf, type TreeNode } from "./conv-tree";
import { stripLeadingTitle, thoughtText } from "./thought-text";
import { initPlugins, WidgetCard, PluginToolCard, isPluginTool, cachedPluginThemes, usePluginThemes, setHostBridge, PluginPanelButtons, PluginComposerButtons, PluginSettings, PluginManager, PluginFrame, transformPrompt } from "./pluginhost";
import { isUnread } from "./unread";
import { NoticeToasts, NoticeTray, PushKinds } from "./notices.tsx";
import { pullNotices, useHiddenUnseen } from "./notices.ts";
const WrappedOverlay = React.lazy(() => import("./wrapped")); // its own chunk: only fetched when opened
const ChatMapOverlay = React.lazy(() => import("./chatmap"));
import { loadDraft, onDraft, pastedImages, saveDraft, setAttached } from "./composer-store";
import { MapComposer, useMapDrop, type PanelAt } from "./map-composer";
import { SubChat } from "./subchat";
import { MsgMenuItems } from "./msg-menu";
import { readTimed, retryTimeout } from "./read-timed";
import { ChatView, EmptyThread, LoadStatus, type ChatBox, type ChatViewProps } from "./chatview";
import { rowPick } from "./map-row";
import { Launcher } from "./launcher.tsx";
import { reveal, type Found } from "./launcher.ts";
import { createReadPusher } from "./reads";
import { choosePlan, needsSignIn, renewedSignin } from "./pick";
import { intoList, mayScrollList, panelFocus, panelFor, parseSub, subFocus } from "./map-focus";
import { answersAsk, askScroll, openAskAt, writing } from "./map-ask";
import { sendOutcome, type SayApi } from "./map-say";
import { opensChat } from "./landing";
import { createNav, type Entry } from "./nav";
import { listenForChatLinks, loadChats, setChatLook } from "./chat-links";
import { ChatChip, ChatName } from "./chat-chip";
import type { View } from "./chatmap-layout";
import { foldInSlices, idle } from "./slice-fold";

marked.setOptions({ gfm: true, breaks: true });

// #region uploads
// Composer chips and held messages live here, outside React: a re-render or a conversation switch
// must not touch an upload in flight. The App sets `fireHeld` to its send path.
let fireHeld: ((h: HeldSend, paths: string[]) => void) | null = null;
const uploads = new UploadStore({
  transport: xhrTransport,
  handover: bgHandover,
  onFire: (h, paths) => { if (fireHeld) fireHeld(h, paths); else console.error("[upload] held message has no sender", h.id); },
});
function useUploads() { return useSyncExternalStore(uploads.subscribe, uploads.getSnapshot); }

// One file chip: name, state, percent and a thin bar while it uploads.
function UploadChip({ u, onRemove, onRetry }: { u: Upload; onRemove?: () => void; onRetry?: () => void }) {
  const body = (
    <>
      {u.isImage && u.preview ? <img className="chip-thumb" src={u.preview} alt={u.name} /> : <span className="chip-clip" aria-hidden="true">📎</span>}
      <span className="chip-name">{u.name}</span>
      {u.status === "uploading" && <span className="chip-pct">{u.percent}%</span>}
      {u.status === "failed" && onRetry && u.retryable !== false && <svg className="chip-retry-ic" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7" /><path d="M21 4v5h-5" /></svg>}
    </>
  );
  return (
    <span className={"chip" + (u.isImage && u.preview ? " chip-img" : "") + (u.status === "uploading" ? " chip-up" : "") + (u.status === "failed" ? " chip-fail" : "")}>
      {u.status === "failed" && onRetry && u.retryable !== false
        ? <button className="chip-main chip-retry" onClick={onRetry} aria-label="Retry upload">{body}</button>
        : <span className="chip-main">{body}</span>}
      {onRemove && <button className="chip-x" onClick={onRemove} aria-label={u.status === "uploading" ? "Cancel upload" : "Remove"}>×</button>}
      {u.status === "uploading" && <span className="chip-bar" role="progressbar" aria-valuenow={u.percent} aria-valuemin={0} aria-valuemax={100}><i style={{ width: u.percent + "%" }} /></span>}
    </span>
  );
}

const ASK_LAND_MS = 10_000; // a card that comes later than this does not move the reader
// A message sent while its files were still uploading: a pending bubble in its own chat.
function HeldSends({ convKey }: { convKey: string | null }) {
  const snap = useUploads();
  const held = [...snap.helds.values()].filter((h) => h.convKey === convKey);
  if (!held.length) return null;
  return (
    <>
      {held.map((h) => (
        <div className="msg" key={h.id}>
          <div className="bubble-user queued">
            <div className="attach-row held-chips">{h.ids.map((id) => { const u = snap.uploads.get(id); return u ? <UploadChip key={id} u={u} onRetry={() => uploads.retryHeld(h.id)} /> : null; })}</div>
            {h.raw && <div className="bubble-user-text">{h.raw}</div>}
          </div>
          {h.status === "failed" ? (
            <div className="user-note held-fail" role="alert">
              <span>{failLine(h.reason || "unknown")}</span>
              <button onClick={() => uploads.retryHeld(h.id)}>Retry</button>
              <button onClick={() => fireDiscard(h.id)}>Discard</button>
            </div>
          ) : <div className="send-ticks-row"><SendTicks state="queued" /></div>}
        </div>
      ))}
    </>
  );
}
let discardHandler: ((id: string) => void) | null = null;
const fireDiscard = (id: string) => discardHandler?.(id);
// #endregion

// Coarse pointer + no hover ≈ phone/tablet. Drives the Enter-to-send vs Enter-newline behaviour.
const IS_TOUCH = typeof window !== "undefined" && !!window.matchMedia && window.matchMedia("(pointer: coarse)").matches;

// Favorites are server-stored, but cache them locally so they show offline and survive a reload,
// and queue offline toggles (id -> desired fav) to replay on reconnect. Fixes favourites vanishing
// or not sticking when offline.
const FAV_LS = "ct-app-favorites", FAV_PENDING_LS = "ct-app-fav-pending";
const loadFavsLocal = (): Set<string> => { try { const a = JSON.parse(localStorage.getItem(FAV_LS) || "[]"); return new Set(Array.isArray(a) ? a.map(String) : []); } catch { return new Set(); } };
const saveFavsLocal = (s: Set<string>) => { try { localStorage.setItem(FAV_LS, JSON.stringify([...s])); } catch { /* */ } };
const loadFavPending = (): Record<string, boolean> => { try { const o = JSON.parse(localStorage.getItem(FAV_PENDING_LS) || "{}"); return o && typeof o === "object" ? o : {}; } catch { return {}; } };
const saveFavPending = (m: Record<string, boolean>) => { try { localStorage.setItem(FAV_PENDING_LS, JSON.stringify(m)); } catch { /* */ } };

// Per-conversation "last read" timestamps (local) — a conversation whose mtime later exceeds this
// shows an unread indicator. Only conversations you've opened get an entry, so the backlog doesn't
// all light up as unread.
const LASTREAD_LS = "ct-app-lastread";
// #region theme (dark / light / system)
type ThemePref = string; // "dark" | "light" | "system" | a plug-in theme id (plugin.json themes)
const THEME_LS = "ct-app-theme";
const themeMql = typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;
const resolvedTheme = (p: ThemePref): "dark" | "light" => (p === "system" ? (themeMql?.matches ? "light" : "dark") : p === "light" || p === "dark" ? p : cachedPluginThemes().find((t) => t.id === p)?.base ?? "dark");
function applyTheme(p: ThemePref) {
  try {
    const cl = document.body.classList;
    cl.toggle("theme-light", resolvedTheme(p) === "light");
    for (const c of [...cl]) if (c.startsWith("theme-p-")) cl.remove(c); // a plug-in theme is body.theme-p-<id>
    if (cachedPluginThemes().some((t) => t.id === p)) cl.add(`theme-p-${p}`);
  } catch { /* body not ready */ }
}
const loadThemePref = (): ThemePref => { try { const v = localStorage.getItem(THEME_LS); return v === "light" || v === "dark" || (v && cachedPluginThemes().some((t) => t.id === v)) ? v : "system"; } catch { return "system"; } }; // default: follow the device
applyTheme(loadThemePref()); // apply before React paints so a returning light-theme user gets no dark flash
// #endregion
const loadLastRead = (): Record<string, number> => { try { const o = JSON.parse(localStorage.getItem(LASTREAD_LS) || "{}"); return o && typeof o === "object" ? o : {}; } catch { return {}; } };
const saveLastRead = (m: Record<string, number>) => { try { localStorage.setItem(LASTREAD_LS, JSON.stringify(m)); } catch { /* */ } };
// Long-press (touch, ~500ms, cancelled on scroll) or right-click (desktop) → open a context menu at
// (x, y). Returns handlers to spread onto the target element.
// A right-click / long-press on an IMAGE must fall through to the browser's own menu (Copy image,
// Save image as) instead of our text menu — the images are served inline, so native save works.
const isImageTarget = (t: EventTarget | null) => (t as HTMLElement | null)?.tagName === "IMG";

// The pressed element is passed along so a menu can offer what was under the finger (a link, code).
function longPressBind(open: (x: number, y: number, target: Element | null) => void) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let sx = 0, sy = 0, fired = false, firedAt = 0, st: Element | null = null;
  const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
  return {
    onContextMenu: (e: React.MouseEvent) => { if (isImageTarget(e.target)) return; e.preventDefault(); open(e.clientX, e.clientY, e.target as Element); },
    // 600ms hold, cancelled by any real movement (a scroll or a normal tap never opens the menu). On
    // an image the hold is left to the browser so its native "save image" sheet can open.
    // Release and movement are heard on the pressed node itself: a reply streaming in replaces that node
    // (its events then never reach React) and re-renders these handlers (a new timer), and either way the
    // hold was never cancelled, so a scroll or a tap on streaming text opened the menu.
    onTouchStart: (e: React.TouchEvent) => {
      if (isImageTarget(e.target)) return;
      const t = e.touches[0]; sx = t?.clientX || 0; sy = t?.clientY || 0; st = e.target as Element; fired = false; clear();
      timer = setTimeout(() => { timer = null; fired = true; firedAt = Date.now(); open(sx, sy, st); }, 600);
      const node = e.target;
      const move = (ev: Event) => { const m = (ev as TouchEvent).touches[0]; if (m && (Math.abs(m.clientX - sx) > 8 || Math.abs(m.clientY - sy) > 8)) clear(); };
      const end = (ev: Event) => {
        clear(); if (fired && ev.type === "touchend" && ev.cancelable) ev.preventDefault();
        node.removeEventListener("touchmove", move); node.removeEventListener("touchend", end); node.removeEventListener("touchcancel", end); node.removeEventListener("pointercancel", clear);
      };
      node.addEventListener("touchmove", move, { passive: true });
      node.addEventListener("touchend", end);
      node.addEventListener("touchcancel", end);
      node.addEventListener("pointercancel", clear); // the browser took the finger over to scroll
    },
    // Swallow the click the browser fires after a long-press so the row doesn't ALSO navigate/open.
    onClickCapture: (e: React.MouseEvent) => { if (fired || Date.now() - firedAt < 700) { e.preventDefault(); e.stopPropagation(); fired = false; } },
  };
}

// What a long-press / right-click landed on inside a message: a link (its absolute URL) and/or code
// (an inline code span, or the whole block it sits in), so the menu can copy just that.
function pressedExtras(target: Element | null): { link?: string; code?: string } {
  const el = target instanceof Element ? target : null;
  if (!el) return {};
  const a = el.closest("a") as HTMLAnchorElement | null;
  const pre = el.closest("pre");
  const code = pre ? (pre.querySelector("code") || pre) : el.closest("code");
  return { link: a?.href || undefined, code: code?.textContent ?? undefined };
}

// #region types
type Model = { id: string; label: string; description?: string; provider?: string; providerLabel?: string; icon?: string; rewind?: boolean; efforts?: { id: string; label: string; model: string }[]; effort?: string; supportsEffort?: boolean; supportedEffortLevels?: string[] }; // supportsEffort: a Claude model that takes a level // efforts: reasoning levels, each with the model id that runs it // provider: the plug-in provider that runs it; rewind: it can edit and delete messages
// A model maker's mark, painted in the text colour: the SVG is only a mask, so no markup from it runs.
// Without one the empty box keeps the rows aligned.
const ModelIcon = ({ svg }: { svg?: string }) => {
  const url = svg ? `url("data:image/svg+xml,${encodeURIComponent(svg)}")` : undefined;
  return <i className={"model-icon" + (url ? "" : " none")} aria-hidden="true" style={url ? { maskImage: url, WebkitMaskImage: url } : undefined} />;
};
const iconOf = (m: Model): string | undefined => (m.provider ? m.icon : CLAUDE_ICON);
// Claude's effort pick; "auto" sends none. A provider's levels come with its model rows instead.
const EFFORT_LABELS: Record<string, string> = { auto: "Auto", low: "Low", medium: "Medium", high: "High", xhigh: "Extra", max: "Max" };
// A row runs under its own id, or one of its effort levels' ids.
const runsModel = (m: Model, id: string): boolean => m.id === id || !!m.efforts?.some((e) => e.model === id);
// The id a pick of this row means: the current level where the row has it, else its default.
const modelAt = (m: Model, effort?: string): string => (m.efforts?.find((e) => e.id === effort) ?? m.efforts?.find((e) => e.id === m.effort) ?? m.efforts?.[0])?.model ?? m.id;

type Conv = { sessionId: string; title: string; cwd: string | null; mtime: number; pending?: boolean; queuedText?: string; parent?: string; typed?: boolean; spawned?: boolean };
type AppEvent =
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
type Phase = "starting" | "waiting" | "thinking" | "writing" | "tool" | "retrying" | "limited" | "compacting" | "idle";

type TurnUsage = { input: number; output: number; thinking: number; cacheCreate: number; cacheRead: number; context: number; total: number; costUsd: number; durationMs: number };

// claude.ai subscription rate-limit windows (the real "session limit"), from the SDK /usage API.
type SubscriptionWin = { utilization: number | null; resetsAt: string | null };
type Subscription = { available: boolean; subscription: string | null; fiveHour: SubscriptionWin | null; sevenDay: SubscriptionWin | null } | null;

type Item =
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

// The model the CLI/SDK reports for a conversation is the RESOLVED id (claude-fable-5-1), but a
// picker entry can carry a context-window suffix (claude-fable-5-1[1m]), so an exact id compare
// misses and the selector shows the raw id instead of highlighting the right row. Match on the base
// id (before any "[...]") and return the picker's own id. Unknown, or the list not loaded yet -> unchanged.
// Without the context suffix ("[1m]") and a Claude id's release date, which a saved chat reports.
const baseModelId = (id: string) => id.replace(/\[[^\]]*\]$/, "").replace(/^(claude-.*)-\d{8}$/, "$1");
function canonicalModelId(reported: string, list: { id: string }[]): string {
  if (!reported || !list.length) return reported;
  if (list.some((m) => m.id === reported)) return reported;
  const base = baseModelId(reported);
  const hit = list.find((m) => baseModelId(m.id) === base);
  return hit ? hit.id : reported;
}
// The model last picked for a new chat on this device. "default" was one until 2026-12-29.
const newChatPick = (): string => { const m = localStorage.getItem("ct-app-model") || ""; return m === "default" ? "" : m; };
// A friendly name for a model the picker list does not carry. The dynamic list from the CLI is only
// the handful of current models, so a conversation that last ran on, say, claude-opus-5 had no row to
// match and the pill showed the raw id — which looks broken. Turn "claude-opus-5" into "Opus 5",
// "claude-opus-4-8" into "Opus 4.8", dropping a claude- prefix and any trailing yyyymmdd date.
function prettyModel(id: string): string {
  if (!id) return "Model";
  let t = id.replace(/^claude-/, "").replace(/\[[^\]]*\]$/, "").replace(/-\d{8}$/, "");
  const parts = t.split("-");
  const fam = parts.shift() || t;
  const family = fam.charAt(0).toUpperCase() + fam.slice(1);
  const version = parts.join(".");
  return version ? `${family} ${version}` : family;
}

// #region api
const J = (r: Response) => r.json();
// What a send carries, kept with a refused message so a bypass can send it again.
type SendBody = { text: string; resume?: string; model?: string; effort?: string; plan?: string; cwd?: string; cid?: string; voice?: boolean; circle?: string };
// A provider's ration refusal; `bypass`: this server lets the person switch it off.
type Refusal = { error?: unknown; code?: string; provider?: string; model?: string; bypass?: boolean };
// The App sends a refused message again (the card sits far below it).
let resendRefused: ((it: Extract<Item, { kind: "ration" }>) => void) | null = null;
// Reject a request that hasn't resolved within `ms`. A hung POST on a weak link never rejects on its
// own, so without this a send would sit "sending" forever and never fall back to the offline queue.
function withTimeout<T>(p: Promise<T>, ms = 12000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
// Every READ goes through withTimeout. A weak link that HANGS rather than fails never settles a bare
// fetch, so loadConv's await would stay "loading" forever and the app looked like it
// was "waiting for the connection" with no way out. Failing fast lets us fall back to the cached view.
// #region Web Push enable/disable (the /app Settings row)
// The terminal overlay has had this for a while, but only there: on mobile its bell is hidden and the
// control lives in the terminal's hamburger drawer. Since the background cache and the status stream
// are /app features, the switch that turns them on belongs in /app too.
const pushSupported = (): boolean =>
  typeof navigator !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const isIOSDevice = (): boolean => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
// Installed to the home screen (iOS uses navigator.standalone, everyone else display-mode).
const isStandalone = (): boolean =>
  (typeof window !== "undefined" && !!window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || (navigator as any).standalone === true;

// Backed by an explicit ArrayBuffer (not the default ArrayBufferLike), because applicationServerKey
// requires a BufferSource over a real ArrayBuffer.
function b64ToUint8(base64: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
// cadence marks a device that can take the coalesced 15s status pushes. Android updates a same-tag
// notification silently; iOS would alert on every one, so it never gets the stream.
const cadenceCapable = (): boolean => /Android/i.test(navigator.userAgent);

// navigator.serviceWorker.ready NEVER settles if no worker ever activates (a failed registration, or
// the script 404ing). Awaiting it bare would leave the settings toggle stuck mid-flight with no
// feedback, so it is bounded like every other await in this file.
// Hand the SW the conversations that are now read. Fire-and-forget: bounded via swReady (a bare
// navigator.serviceWorker.ready never settles when no worker activates) and harmless if there is none.
async function notifySwRead(ids: string[]): Promise<void> {
  try {
    if (typeof navigator === "undefined" || !navigator.serviceWorker) return;
    const reg = await swReady(2000);
    (reg.active || navigator.serviceWorker.controller)?.postMessage({ type: "ct-read", ids });
  } catch { /* no SW here, or it never activated */ }
}
function swReady(ms = 5000): Promise<ServiceWorkerRegistration> {
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error("no active service worker")), ms)),
  ]);
}
async function getPushSub(): Promise<PushSubscription | null> {
  try { const reg = await swReady(); return await reg.pushManager.getSubscription(); } catch { return null; }
}
async function enablePush(): Promise<{ ok: boolean; error?: string }> {
  if (!pushSupported()) return { ok: false, error: isIOSDevice() ? "On iOS, install to the Home Screen first" : "Not supported in this browser" };
  let perm = Notification.permission;
  if (perm !== "granted") perm = await Notification.requestPermission();
  if (perm !== "granted") return { ok: false, error: "Blocked in browser settings" };
  try {
    const reg = await swReady();
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { key } = await withTimeout(fetch("/_ct/vapidPublicKey", { credentials: "same-origin" }).then((r) => r.json()));
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToUint8(key) });
    }
    await withTimeout(fetch("/_ct/subscribe", {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...(sub.toJSON() as Record<string, unknown>), cadence: cadenceCapable(), ua: navigator.userAgent }),
    }));
    return { ok: true };
  } catch (e) { return { ok: false, error: String((e as Error)?.message || e) }; }
}
async function disablePush(): Promise<void> {
  const sub = await getPushSub();
  if (!sub) return;
  await fetch("/_ct/unsubscribe", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
  try { await sub.unsubscribe(); } catch { /* already gone */ }
}
// #endregion

const api = {
  models: () => withTimeout(fetch("/app/api/models").then(J)),
  unlistedModel: (id: string) => withTimeout(fetch("/app/api/models?model=" + encodeURIComponent(id)).then(J)),
  convs: (offset = 0) => withTimeout(fetch(`/app/api/conversations?offset=${offset}`).then(J)),
  // `since` = the caller's transcript-event cursor; the server replies delta:true with only the events
  // after it. Reopening a long chat costs a few KB instead of the whole transcript.
  // Cursor only, no events. Used to make a live-streamed conversation warmable again without paying
  // for the whole transcript.
  convMeta: (id: string) => withTimeout(fetch(`/app/api/conversation/${encodeURIComponent(id)}?meta=1`).then(J)),
  // `store`: the answer goes into the cache with its cursor, so without the half-written reply.
  conversation: (id: string, since?: string, store?: boolean) =>
    readTimed(`/app/api/conversation/${encodeURIComponent(id)}?${new URLSearchParams({ ...(since ? { since } : {}), ...(store ? { src: "sw" } : {}) })}`, async (r) => {
      const d = await r.json().catch(() => null);
      if (!r.ok || !d) throw new Error(d?.error || `HTTP ${r.status}`); // an error body is not an empty history
      return d;
    }),
  start: (b: { text: string; resume?: string; model?: string; effort?: string; cwd?: string; cid?: string; voice?: boolean; circle?: string }) =>
    fetch("/app/api/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, human: true, tz: clientTz() }) }).then(J),
  send: (b: { id: string; text: string; cid?: string }) =>
    fetch("/app/api/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, human: true, tz: clientTz() }) }).then(J),
  deleteFrom: (b: { id: string; uuid: string }) =>
    fetch("/app/api/delete-from", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then(J),
  edit: (b: { id: string; uuid: string; text: string; cid: string; model?: string }) =>
    fetch("/app/api/edit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, tz: clientTz() }) }).then(J),
  setups: (provider?: string): Promise<{ providers?: SetupRow[] }> => withTimeout(fetch("/app/api/setup" + (provider ? "?provider=" + encodeURIComponent(provider) : "")).then(J), 4000),
  setupAnswer: (b: { provider: string; answer: "skip" | "start" }) => withTimeout(fetch("/app/api/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, tz: clientTz() }) }).then(J)),
  handoff: (b: { id: string; model: string }) => withTimeout(fetch("/app/api/handoff", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) }).then(J)),
  setModel: (b: { id: string; model?: string; effort?: string }) =>
    fetch("/app/api/model", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then(J),
  interrupt: (id: string) => fetch("/app/api/interrupt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) }),
  rationBypass: (b: { provider: string; model?: string }): Promise<{ ok?: boolean; error?: string }> =>
    withTimeout(fetch("/app/api/ration/bypass", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then(J)),
  reads: () => withTimeout(fetch("/app/api/reads").then(J)),
  pushReads: (reads: Record<string, number>) =>
    fetch("/app/api/reads", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reads }) }).then(J),
  favorites: () => withTimeout(fetch("/app/api/favorites").then(J)),
  toggleFav: (id: string, fav: boolean) =>
    fetch("/app/api/favorites", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, fav }) }).then(J),
  setTitle: (id: string, title: string) =>
    fetch("/app/api/title", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, title }) }).then(J),
  del: (id: string) => fetch("/app/api/delete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) }).then(J),
  context: (id: string) => withTimeout(fetch(`/app/api/context?id=${encodeURIComponent(id)}`).then(J)),
  compact: (id: string) => fetch("/app/api/compact", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) }).then(J),
  usage: () => withTimeout(fetch("/app/api/usage").then(J)),
  ration: () => withTimeout(fetch("/app/api/ration").then(J)),
  plan: () => withTimeout(fetch("/app/api/plan").then(J)),
  planPost: (path: string, body?: object) =>
    fetch("/app/api/plan" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }).then(J),
  planRename: (id: string, name: string) =>
    fetch("/app/api/plan/" + id, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) }).then(J),
  planDisconnect: (id: string) => fetch("/app/api/plan/" + id, { method: "DELETE" }).then(J),
  statuses: () => withTimeout(fetch("/app/api/statuses").then(J)),
  search: (q: string): Promise<SearchResult> => withTimeout(fetch(`/app/api/search?q=${encodeURIComponent(q)}`).then(async (r) => {
    const d = (await r.json().catch(() => null)) as SearchResult | null;
    if (!r.ok || !d || d.error) throw new Error(d?.error || `HTTP ${r.status}`);
    return d;
  })),
  answerAsk: (id: string, askId: string, answer: string) =>
    fetch("/app/api/ask-answer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, askId, answer, human: true }) }).then(J),
};
// #endregion

// #region search
type SearchHit = { sessionId: string; title: string; snippet: string; count: number; mtime: number; cwd: string | null };
// `titles`: chats found by title among all of them; a server from before 2026-12-28 sends none.
type SearchResult = { results?: SearchHit[]; titles?: Conv[]; indexing?: boolean; progress?: number; error?: string };
// #endregion

// Strip machine-added noise from a user turn before it's shown or compared: the hidden voice-mode
// directive we append to voice turns, and the harness's "[Image: original …]" attachment note. Done
// on the client so the directive never leaks into a bubble and so optimistic vs echoed turns match
// for dedup, regardless of whether the server build already strips them.
function sanitizeUserText(t: string): string {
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

// Context window size (tokens) cached PER CONVERSATION. The window is a property of the model, so a
// single global value was wrong: reopening a 200k chat after a 1M one divided the real tokens by the
// stale 1M window and badly under-read the ring (e.g. 17% for a chat that was ~88% full). We cache
// the real window (from getContextUsage) per session id, and fall back to the default window — never
// to another conversation's max. A legacy bare-number value parses to a non-object and is ignored.
const CTXMAX_KEY = "ct-app-ctxmax";
function ctxMaxMap(): Record<string, number> {
  try { const p = JSON.parse(localStorage.getItem(CTXMAX_KEY) || "{}"); return p && typeof p === "object" ? p : {}; } catch { return {}; }
}
function ctxMaxGet(id?: string | null): number {
  if (id) { const v = ctxMaxMap()[id]; if (v) return Number(v) || DEFAULT_CTX; }
  return DEFAULT_CTX;
}
function ctxMaxSet(id: string, max: number): void {
  if (!id || !max) return;
  try {
    const m = ctxMaxMap(); m[id] = max;
    const keys = Object.keys(m); if (keys.length > 200) delete m[keys[0]]; // bound the map
    localStorage.setItem(CTXMAX_KEY, JSON.stringify(m));
  } catch { /* */ }
}
// The active conversation's real window, so a compaction card (reduced in applyEvent, which has no
// conversation id in scope) shows a sensible percentage. Updated whenever the active gauge refreshes.
let activeCtxMax = DEFAULT_CTX;

// Freeze every live thinking block (one with a start and no end). The normal path is an exact
// block_end from the stream; this covers the turn ending or the socket dying without one.
function freezeOpen(items: Item[], all = false): Item[] {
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
function findBlock(items: Item[], bid: string): number {
  for (let i = items.length - 1; i >= 0 && i >= items.length - 40; i--) {
    const it = items[i];
    if ((it.kind === "assistant" || it.kind === "thinking") && it.bid === bid) return i;
  }
  return -1;
}

// The one fold from events to items. Pure and order-preserving: everything appends, deltas grow
// their own block by id, and the few events that update an existing item (tool results, subagent
// progress, ask answers, usage stamps) find it by its own id.
function applyEvent(items: Item[], e: AppEvent): Item[] {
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

const contentToText = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((b: any) => (typeof b === "string" ? b : b?.type === "text" ? b.text : b?.text || "")).join("\n") : c == null ? "" : JSON.stringify(c, null, 2);

// #region conversation stores — ONE owner of items + SSE socket + cache, per conversation
// Every conversation the app touches this session is a ConvStore, held by the ConvManager in a Map
// keyed by id. A store is the single source of truth for that conversation's messages, its live/busy
// flag, its cache writer, and its ONE EventSource. Because connect() is guarded and there is one
// store per id, there is never more than one socket per conversation. Switching conversations just
// re-points the view at another store (no copy, no reconnect); background streaming is simply "a
// busy non-view store stays connected". React renders the active store via useSyncExternalStore.

const EMPTY_ITEMS: Item[] = []; // stable identity for the no-conversation view

export interface StoreHooks {
  onInit: (store: ConvStore, sessionId: string) => void; // a new-chat temp id learned its real session id
  onResult: (store: ConvStore) => void;                  // a turn finished (reorder the sidebar)
  onEvent: (store: ConvStore, e: AppEvent) => void;      // raw event tap (voice mode + stall clock)
  onContext: (store: ConvStore) => void;                 // refresh the context gauge
  onResync: (store: ConvStore) => void;                  // the runner's log is a different epoch than our cursor: reload from the transcript
  onList: () => void;                                    // the chat list changed on the server
}

// How long an unacknowledged optimistic user turn keeps the conversation "busy" once the SERVER has
// reported idle. Past this it's an orphan (dead turn, or a backend restart) and is dropped.
const ECHO_TTL = 30_000;
// Server heartbeat is every 15s; three missed in a row means the socket is gone.
const HB_DEAD = 50_000;

class ConvStore {
  id: string;
  items: Item[] = [];
  version = 0;           // bumped on any change — the useSyncExternalStore snapshot
  seq = -1;             // last _seq seen: the resume cursor, sent as ?since= on every reconnect
  fromStart = false;    // a chat the server began: take the whole replayed turn, this page holds none of it
  epoch: string | null = null; // which live log `seq` belongs to; a different epoch on the server means reload
  private connectMode: "resume" | "tail" | "full" = "full"; // how the current socket was opened (decides what hello does to seq)
  lastHb = 0;           // last heartbeat or event; a socket quiet past HB_DEAD is dead, not idle
  phase: Phase = "idle";
  phaseSince = 0;
  phaseDetail: string | undefined = undefined;
  model: string | null = null;  // what THIS conversation runs on (init / model events / replay), not the picker default
  runModel: string | null = null; // the model the live process runs on: only init / model events set it, a pick does not
  effort: string | null = null;    // this conversation's Claude effort pick (replay / effort events / a pick); null: not known yet
  runEffort: string | null = null; // the pick the running turn started on: effort events only
  circle: string | null = null;   // the project a chat not started yet was begun in (the map's composer)
  plan: string | null = null;     // the plan THIS conversation's next message runs on (replay / init / plan events / a pick)
  runPlan: string | null = null;  // the plan the live process runs on: init / plan events only
  ctx: { used: number; max?: number } | null = null; // context occupancy from the stream; the ring reads this
  busy = false;
  cwd: string | null = null;
  compacting = false;
  private compactLive = false; // the server said so (not only our own click)
  compactStart = 0;
  hydrated = false;     // items loaded from cache or network at least once
  cur = "";             // the server's cursor for the transcript events these items were reduced from
  replaceNext = false;  // the live tail we hold has a hole: the next reconcile takes the server's view whole
  // Live SSE events grow `items` but are NOT transcript events, so they do not advance cur. Once
  // that has happened the cursor no longer describes what we hold, and asking for events after it would
  // re-deliver everything the stream already rendered (duplicate bubbles). evDirty marks the cursor
  // untrustworthy; it is cleared only by a full reconcile or a clean delta fold.
  evDirty = false;
  touched = Date.now(); // LRU key for evicting idle in-memory stores
  es: EventSource | null = null;
  // Optimistic user turns awaiting their SSE echo. Timestamped, because an echo that never arrives
  // (the turn died, or the backend restarted mid-turn) otherwise pins busy=true through every
  // reconcile below: stuck Stop button, and markRead is gated on !busy so the unread dot sticks too.
  private pendingEcho: { cid?: string; text: string; at: number }[] = [];
  sendState: "sending" | "delivered" | "read" | "queued" | "failed" | null = null; // delivery of the latest sent turn (Google-Messages-style ticks)
  private cacheTimer: ReturnType<typeof setTimeout> | null = null;
  private cachedItems: Item[] = [];   // what the offline cache holds: the tail-diff baseline for its writer
  private lastWrite = 0;
  private subs = new Set<() => void>();
  private mgr: ConvManager;
  // Names this store's socket to the server, so a reconnect replaces its own stale subscriber there
  // instead of pushing out another tab's live one (the reconnect ring of 2026-10-28). Per store, not
  // per tab: two stores for one conversation must never replace each other.
  private readonly cl = Math.random().toString(36).slice(2, 12);
  constructor(id: string, mgr: ConvManager) { this.id = id; this.mgr = mgr; }

  subscribe = (l: () => void) => { this.subs.add(l); return () => { this.subs.delete(l); }; };
  signal() { this.version++; for (const l of this.subs) l(); }            // notify view only
  private touch() { this.version++; this.touched = Date.now(); for (const l of this.subs) l(); this.scheduleCache(); } // notify + cache

  // ---- the one and only EventSource ----
  connect(tail = false) {
    if (this.es) return; // already the single socket for this conversation
    // With a cursor from a known epoch, RESUME: the server replays exactly what we missed. That is
    // the whole fix for "sent from my phone, never showed on the laptop": a fresh EventSource carries
    // no Last-Event-ID, so a deliberate reconnect used to ask for future-only and drop the gap.
    const resume = this.epoch && this.seq >= 0;
    const q = "?" + new URLSearchParams({ ...(resume ? { epoch: this.epoch!, since: String(this.seq) } : tail ? { tail: "1" } : {}), cl: this.cl });
    this.connectMode = resume ? "resume" : tail ? "tail" : "full";
    let es: EventSource;
    try { es = new EventSource(`/app/stream/${encodeURIComponent(this.id)}${q}`); } catch { return; }
    this.es = es;
    this.lastHb = Date.now();
    es.onmessage = (ev) => { let e: AppEvent; try { e = JSON.parse(ev.data); } catch { return; } this.lastHb = Date.now(); this.ingest(e); };
    es.onerror = () => { if (es.readyState === EventSource.CLOSED) this.disconnect(); }; // 404/fatal -> drop; transient -> browser retries the same socket
    this.signal(); // connected flips -> re-render (the Stop button depends on it)
  }
  disconnect() {
    if (!this.es) return;
    try { this.es.onmessage = null; this.es.onerror = null; this.es.close(); } catch { /* */ }
    this.es = null;
    this.signal(); // connected flips -> re-render so a stale Stop button clears
  }
  get connected() { return !!this.es; }

  // ---- event reduction (the single applyEvent per conversation) ----
  ingest(e: AppEvent) {
    if (e.t === "hb") return; // lastHb already stamped in onmessage
    if (e.t === "convs") { this.mgr.hooks?.onList(); return; }
    if (e.t === "hello") {
      if (e.resync || (this.epoch && e.epoch !== this.epoch)) {
        // Our cursor belongs to a log this runner never had (it restarted; the browser's own retry says
        // so only by the new epoch) or the log no longer reaches back to it. Drop it and reload.
        this.replaceNext = true; this.evDirty = true;
        this.epoch = e.epoch; this.seq = -1;
        this.mgr.hooks?.onResync(this);
        return;
      }
      this.epoch = e.epoch;
      // Adopt the server's cursor ONLY on a first connect that has no position yet (seq < 0): a
      // future-only / full-replay socket, where jumping to the top avoids re-rendering the current
      // buffer we already hold from the transcript. Once we have ANY position, DON'T touch seq here.
      // The browser's own EventSource auto-retry reuses the socket (connectMode stays stale) but DOES
      // send Last-Event-ID, so the server replays the gap right after this hello; bumping to the top
      // first made every gap event look already-seen and dropped it, cutting the START off a block
      // that was mid-stream when the socket dropped. Let the replayed events advance seq themselves.
      if (this.seq < 0 && !this.fromStart) this.seq = e.seq;
      this.fromStart = false;
      return;
    }
    if (typeof e._seq === "number") { if (e._seq <= this.seq) return; this.seq = e._seq; }
    this.evDirty = true; // a live event: the transcript cursor no longer matches what we hold
    this.mgr.hooks?.onEvent(this, e);
    // The agent has "read" our turn the moment it starts producing (fills the delivery ticks).
    if ((this.sendState === "sending" || this.sendState === "delivered") && (e.t === "text" || e.t === "text_delta" || e.t === "thinking" || e.t === "thinking_delta" || e.t === "thinking_progress" || e.t === "tool_use")) this.setSendState("read");
    switch (e.t) {
      case "init":
        if (e.sessionId && e.sessionId !== this.id) this.mgr.rebind(this, e.sessionId);
        if (e.model) { this.model = e.model; this.runModel = e.model; }
        if (e.plan) { this.plan = e.plan; this.runPlan = e.plan; }
        this.mgr.hooks?.onInit(this, e.sessionId);
        return;
      case "status": {
        this.phase = e.phase; this.phaseSince = e.since; this.phaseDetail = e.detail;
        // A page that opened mid-compaction, or missed its end, learns it from the phase.
        if (e.phase === "compacting") { this.compacting = this.compactLive = true; this.compactStart ||= e.since; }
        else if (this.compactLive) { this.compacting = this.compactLive = false; this.compactStart = 0; }
        const b = e.phase !== "idle";
        if (b !== this.busy) this.busy = b;
        if (!b) { this.items = freezeOpen(this.items); this.touch(); } else this.signal();
        return;
      }
      case "block_end": {
        // Exact end of a streamed block. Freezes a thinking timer the moment the model stops
        // thinking, instead of whenever the next unrelated event happened to land.
        const i = findBlock(this.items, e.bid);
        if (i >= 0) { const it = this.items[i]; if (it.kind === "thinking" && it.started && it.elapsed == null) { const c = this.items.slice(); c[i] = { ...it, elapsed: Date.now() - it.started }; this.items = c; this.touch(); } }
        return;
      }
      case "context": this.ctx = { used: e.used, max: e.max ?? this.ctx?.max }; this.signal(); this.mgr.hooks?.onContext(this); return;
      case "model": this.model = e.model; this.runModel = e.model; this.signal(); return;
      case "pick": this.plan = e.plan ?? this.plan; this.model = e.model ?? this.model; this.effort = e.effort ?? this.effort; this.signal(); return;
      case "plan": this.plan = e.plan; this.runPlan = e.plan; this.signal(); return;
      case "effort": this.effort = e.effort; this.runEffort = e.effort; this.signal(); return;
      case "busy": if (this.busy !== e.busy) { this.busy = e.busy; if (!e.busy) { this.items = freezeOpen(this.items); this.touch(); } else this.signal(); } return;
      case "compacting":
        this.compacting = this.compactLive = e.active; this.compactStart = e.active ? (this.compactStart || Date.now()) : 0; this.signal(); return;
      case "compact":
        this.compacting = this.compactLive = false; this.compactStart = 0;
        this.items = applyEvent(this.items, e); this.touch(); this.mgr.hooks?.onContext(this); return;
      case "user": {
        // Our own turn echoed back: matched by the cid we sent (exact), falling back to text for an
        // echo from before cids existed. Anything else is another device's, the terminal's, or a peer
        // agent's turn, and simply appends: with block ids a reply in progress keeps growing in its
        // own block above it, so there is nothing to pin or tag any more.
        const clean = sanitizeUserText(e.text);
        // A held message, or a held message now running: it is one bubble (by its id) whose state
        // changes. Running, it moves to the end, under the answer it waited for.
        if (e.held || e.ranOn || e.released) {
          const pe = e.cid ? this.pendingEcho.findIndex((p) => p.cid === e.cid) : -1;
          if (pe !== -1) { this.pendingEcho.splice(pe, 1); if (this.sendState === "sending") this.setSendState("delivered"); }
          const at = this.items.findIndex((x) => x.kind === "user" && !!x.uuid && (x.uuid === e.uuid || x.uuid === e.cid));
          const rest = at === -1 ? this.items : [...this.items.slice(0, at), ...this.items.slice(at + 1)];
          this.items = e.held && at !== -1 ? this.items.map((x, k) => (k === at ? { ...x, held: true, wait: e.wait } : x)) : applyEvent(e.held ? rest : freezeOpen(rest), e);
          this.touch(); return;
        }
        const i = e.cid ? this.pendingEcho.findIndex((p) => p.cid === e.cid) : this.pendingEcho.findIndex((p) => p.text === clean);
        if (i !== -1) { this.pendingEcho.splice(i, 1); if (this.sendState === "sending") this.setSendState("delivered"); return; }
        const last = this.items[this.items.length - 1];
        if (last && last.kind === "user" && sanitizeUserText(last.text) === clean) return;
        this.items = applyEvent(this.items, e); this.touch(); return;
      }
      case "result":
        this.busy = false; this.items = applyEvent(this.items, e); this.touch();
        if (e.usage?.context) this.ctx = { used: e.usage.context, max: this.ctx?.max }; // replay has no context events; the result carries the same number
        this.mgr.hooks?.onResult(this); this.mgr.hooks?.onContext(this); return;
      case "error":
        this.busy = false; this.items = [...freezeOpen(this.items), { kind: "assistant", text: "\n\n_error: " + e.message + "_", at: Date.now() }]; this.touch(); return;
      case "closed": this.items = freezeOpen(this.items); this.phase = "idle"; this.touch(); this.disconnect(); return;
      default: this.items = applyEvent(this.items, e); this.touch(); return;
    }
  }

  // ---- mutations from the UI ----
  // `queued` defaults to "a turn is already running", which is the whole point: the bubble is added
  // now (so the send is visibly acknowledged) but pinned BELOW the reply that is still streaming
  // instead of splitting it. doEdit passes false, because a rewind cancels the running turn and its rerun
  // must appear under the edited bubble, not above it.
  // The server refused the turn (e.g. the session runs in a terminal tab): show its one line under the bubble.
  sendRefused(message: string) { this.pendingEcho = []; this.busy = false; this.sendState = null; this.items = [...freezeOpen(this.items), { kind: "assistant", text: "\n\n_" + message + "_", at: Date.now() }]; this.touch(); }
  // A refusal the owner can bypass keeps the message's body for the second send.
  refused(r: Refusal, body: SendBody) {
    this.sendRefused(String(r.error));
    if (r.code !== "ration" || !r.bypass || !r.provider) return;
    this.items = [...this.items.slice(0, -1), { kind: "ration", text: String(r.error), provider: r.provider, model: r.model ?? "", body }]; this.touch();
  }
  // The refused message goes out again: its bubble is already there.
  retrySend(it: Item, text: string, cid?: string) { this.items = this.items.filter((x) => x !== it); this.pendingEcho.push({ cid, text, at: Date.now() }); this.busy = true; this.setSendState("sending"); this.touch(); }
  addOptimisticUser(text: string, cid?: string) { this.pendingEcho.push({ cid, text, at: Date.now() }); this.items = applyEvent(this.items, { t: "user", text, at: Date.now(), ...(cid ? { uuid: cid } : {}), ...(this.busy ? { midTurn: true } : {}) }); this.busy = true; this.setSendState("sending"); this.touch(); }
  // Edit-and-rerun: drop the edited user bubble + everything after it (the forked turn streams in
  // below), and restore the pre-edit view if the server rejects the edit.
  truncateFrom(index: number) { this.items = this.items.slice(0, Math.max(0, index)); this.pendingEcho = []; this.touch(); }
  restore(items: Item[]) { this.items = items; this.pendingEcho = []; this.busy = false; this.setSendState(null); this.touch(); }
  // Delivery ticks for the most-recent sent turn (Google Messages: 1 tick sending -> 2 ticks delivered
  // -> 2 filled ticks when the agent reads/starts). Persists on the turn (no fade); a new send resets it.
  setSendState(s: ConvStore["sendState"]) { this.sendState = s; this.signal(); }
  answerAsk(askId: string, answer: string) { this.items = this.items.map((it) => (it.kind === "ask" && it.askId === askId ? { ...it, answered: answer } : it)); this.touch(); }
  // Put an ask card back to unanswered: the optimistic mark is a lie if the answer never reached the
  // server, and a card that looks answered while the turn is still parked in the tool call is the
  // worst of both worlds (see deliverAsk).
  // Make this chat's open questions match the server's pending ones (the only ones that can unblock
  // the turn): add any we never received, and close any the server no longer has (answered on another
  // device, or a transcript copy of an ask that the live runner replaced). A closed one keeps its
  // place in the thread but can no longer be answered or be the target of the composer.
  mergeAsks(pending: { askId: string; question: string; options?: { label: string; description?: string }[]; multiSelect?: boolean; allowText?: boolean; code?: string; approval?: boolean }[]) {
    const ids = new Set(pending.map((a) => a.askId));
    let items = this.items.map((it) => (it.kind === "ask" && it.answered === undefined && !ids.has(it.askId) ? { ...it, answered: "" } : it));
    for (const a of pending) {
      if (!items.some((it) => it.kind === "ask" && it.askId === a.askId)) {
        items = [...items, { kind: "ask", askId: a.askId, question: a.question, options: a.options || [], multiSelect: a.multiSelect, allowText: a.allowText, code: a.code, approval: a.approval }];
      }
    }
    this.items = items; this.touch();
  }
  // The same for plug-in widgets: add any open on the server, close any it no longer has.
  mergeWidgets(pending: { widgetId: string; plugin: string; widget: string; props?: Record<string, unknown>; title?: string }[]) {
    const ids = new Set(pending.map((w) => w.widgetId));
    let items = this.items.map((it) => (it.kind === "widget" && !it.result && !ids.has(it.widgetId) ? { ...it, result: { cancelled: true as const } } : it));
    for (const w of pending) {
      if (!items.some((it) => it.kind === "widget" && it.widgetId === w.widgetId)) items = [...items, { kind: "widget", widgetId: w.widgetId, plugin: w.plugin, widget: w.widget, props: w.props || {}, ...(w.title ? { title: w.title } : {}) }];
    }
    this.items = items; this.touch();
  }
  // After a tail was folded in: the transcript's own copy of an open question or widget cannot unblock
  // the turn, so the server's open ones take its place. The items then differ from the transcript.
  openPending(asks: Parameters<ConvStore["mergeAsks"]>[0], widgets: Parameters<ConvStore["mergeWidgets"]>[0]) {
    const ids = new Set([...asks.map((a) => a.askId), ...widgets.map((w) => w.widgetId)]);
    this.items = this.items.filter((it) => !(it.kind === "ask" && it.answered === undefined && !ids.has(it.askId)) && !(it.kind === "widget" && !it.result && !ids.has(it.widgetId)));
    this.mergeAsks(asks); this.mergeWidgets(widgets);
    this.evDirty = true;
  }
  unanswerAsk(askId: string) { this.items = this.items.map((it) => (it.kind === "ask" && it.askId === askId ? { ...it, answered: undefined } : it)); this.touch(); }
  setBusy(b: boolean) { if (this.busy === b) return; this.busy = b; this.signal(); }
  beginCompact() { this.compacting = true; this.compactStart = Date.now(); this.signal(); }
  endCompactFallback() { if (this.compacting) { this.compacting = false; this.compactStart = 0; this.signal(); } }
  showItems(items: Item[]) { this.items = items; this.signal(); } // transient placeholder view (offline note / queued)
  // An open of this chat on its way: the view says so until the rows are there, or why they are not.
  private loads = 0;
  loadSince: number | null = null;
  loadFailed = "";
  loadStart() { if (!this.loads++) this.loadSince = Date.now(); this.loadFailed = ""; this.signal(); }
  loadEnd() { if (!--this.loads) this.loadSince = null; this.signal(); }
  // A socket that has not carried a heartbeat or an event in this long is dead, whatever the browser
  // thinks. Reconnect resumes from `seq`, so nothing is lost. Replaces the stall watchdog, which had
  // to guess from silence and reloaded the whole conversation with no cursor when it guessed wrong.
  deadSocket(now = Date.now()): boolean { return !!this.es && this.lastHb > 0 && now - this.lastHb > HB_DEAD; }

  // ---- hydration + reconcile (the cache-vs-network policy) ----
  // The model this conversation runs on, from a /conversation answer. Model events carry no item, so
  // the item fold drops them: a reloaded page showed the new-chat default for every chat that was not
  // streaming, instead of the model that chat ran on (Ian, 2026-11-29). The server's per-chat choice
  // wins; an older chat with no stored choice falls back to the transcript's last model event.
  adoptModel(d: { model?: string | null; modelChoice?: string | null; plan?: string | null; planChoice?: string | null; effort?: string; live?: boolean; events?: AppEvent[] }) {
    if (d.effort && d.effort !== this.effort) { this.effort = d.effort; this.signal(); }
    if (d.live && d.plan) this.runPlan = d.plan;
    if (d.planChoice && d.planChoice !== this.plan) { this.plan = d.planChoice; this.signal(); }
    let evModel: string | null = null;
    for (const e of d.events || []) if (e.t === "model" && e.model) evModel = e.model;
    const m = d.modelChoice || evModel || d.model;
    if (d.live && d.model) this.runModel = d.model;
    if (m && m !== this.model) { this.model = m; this.signal(); }
  }
  // `cached`: the items came out of the offline cache. Server items did not, and calling them cached left
  // a cache with only the tail written later (and a chat that opened from the network was never cached).
  hydrate(items: Item[], meta: { busy?: boolean; cwd?: string | null; cur?: string }, cached = false) {
    // A thinking timer that was live when the cache was written is stale now, whatever the clock
    // says: one read "Thinking 382m" the evening after a restart. Freeze every one on the way in.
    items = freezeOpen(items, true);
    this.items = items; this.cachedItems = cached ? items : []; this.hydrated = true;
    if (!cached) this.saveSoon();
    if (meta.busy != null) this.busy = meta.busy;
    if (meta.cwd != null) this.cwd = meta.cwd;
    if (meta.cur != null) { this.cur = meta.cur; this.evDirty = !meta.cur; }
    this.signal();
  }
  // Fold a tail of raw transcript events onto what we already have. Used for the `?since=` catch-up and
  // for the events the service worker parked while the app was closed. Appending, never replacing, so
  // it needs none of reconcile's localAhead protection — but it must still swallow the echo of a turn
  // we rendered optimistically, or the bubble would appear twice.
  applyDelta(events: AppEvent[], cur: string, meta?: { busy?: boolean; cwd?: string | null; partial?: boolean; epoch?: string | null; seq?: number }) {
    const cut = Date.now() - ECHO_TTL;
    this.pendingEcho = this.pendingEcho.filter((p) => p.at > cut);
    let items = meta ? settleHeld(this.items, events.flatMap((e) => (e.t === "user" && e.held ? [{ kind: "user", text: e.text, uuid: e.uuid, held: true }] : []))) : this.items;
    for (const e of events) {
      if (e.t === "user") {
        const clean = sanitizeUserText(e.text);
        const i = this.pendingEcho.findIndex((p) => p.text === clean);
        if (i !== -1) { this.pendingEcho.splice(i, 1); continue; }
        const last = items[items.length - 1];
        if (last && last.kind === "user" && sanitizeUserText(last.text) === clean) continue;
      }
      items = applyEvent(items, e);
    }
    this.items = items;
    this.cur = cur;
    this.evDirty = !cur || !!meta?.partial; // items and cursor were advanced together, so it is trustworthy again
    this.adoptPosition(meta);
    this.hydrated = true;
    if (meta?.cwd !== undefined) this.cwd = meta.cwd;
    if (meta?.busy != null) this.busy = this.pendingEcho.length > 0 ? true : meta.busy;
    this.touch();
  }
  // An answer holds everything the live log had up to `seq`: the stream resumes from there, not before.
  private adoptPosition(m?: { epoch?: string | null; seq?: number }) {
    if (!m?.epoch || typeof m.seq !== "number" || m.seq < 0) return;
    if (this.epoch !== m.epoch) { this.epoch = m.epoch; this.seq = m.seq; }
    else if (m.seq > this.seq) this.seq = m.seq;
  }
  // Server transcript is truth for committed history. We keep our own tail when it's AHEAD of the
  // server (live tokens, or a just-sent turn not yet in the transcript) so nothing flickers away.
  reconcile(items: Item[], meta: { busy: boolean; cwd: string | null; cur?: string; epoch?: string | null; seq?: number; partial?: boolean }) {
    this.cwd = meta.cwd; this.hydrated = true;
    // `partial`: the snapshot also holds the running turn's half-written blocks, which are not
    // transcript events, so the cursor cannot serve a later delta fetch.
    if (meta.cur != null) { this.cur = meta.cur; this.evDirty = !meta.cur || !!meta.partial; }
    // Expire orphaned optimistic echoes BEFORE computing localAhead below. The server emits the user
    // echo within a second of accepting a turn, so one this old is never arriving (dead turn, backend
    // restart). Left in place it pins localAhead true forever, and the client then discards the server
    // transcript on every reconcile: the reply is on disk and never rendered until the store is thrown
    // away. That is the "no response until the server rebooted" bug, and it also pinned busy=true,
    // which kept the Stop button up and blocked markRead. Not conditional on meta.busy: an orphan from
    // an earlier turn would otherwise keep discarding the transcript while a later turn runs.
    { const cut = Date.now() - ECHO_TTL; this.pendingEcho = this.pendingEcho.filter((p) => p.at > cut); }
    this.items = settleHeld(this.items, items);
    const localAhead = !this.replaceNext && (this.pendingEcho.length > 0 || (this.busy && this.items.length >= items.length));
    this.replaceNext = false;
    if (!localAhead) {
      // Carry over any turn of ours the transcript hasn't got yet (see trailingUnsent) instead of
      // replacing it away. Empty in the normal case, so this is the same wholesale replace it was.
      const unsent = this.trailingUnsent(items);
      const merged = unsent.length ? [...items, ...unsent] : items;
      this.items = keepSame(this.items, merged);
      this.saveSoon();
      // The transcript already holds every live event up to the server's cursor at the time it was
      // read. Resuming the stream from our older cursor replayed those events on top of it: a reply
      // and its tool calls appeared twice after switching back to a running chat, and the doubled
      // rows shifted every block below them.
      this.adoptPosition(meta);
    }
    // Trust the server's busy on a fresh reconcile so a stale cached busy clears (otherwise a finished
    // turn keeps the Stop button up). Stay busy only while we hold an unacknowledged optimistic send.
    this.busy = this.pendingEcho.length > 0 ? true : meta.busy;
    this.signal();
  }

  // Turns at the END of our list that the server transcript doesn't have. A message sent while a turn
  // is already streaming sits in the runner's input queue, and only reaches the transcript when the
  // SDK actually starts it — which can be minutes later. In that window the transcript is genuinely
  // missing a turn we know about, so a full replace deletes the bubble while the agent is about to
  // answer it: the message vanishes and the reply appears with nothing above it. Text comparison uses
  // sanitizeUserText, so voice decoration and image tags don't cause a false miss (= a duplicate).
  private trailingUnsent(server: Item[]): Item[] {
    const seen = new Set<string>();
    for (const it of server) if (it.kind === "user") seen.add(sanitizeUserText(it.text));
    const out: Item[] = [];
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      if (it.kind !== "user") break;                    // only a contiguous tail of user turns
      if (seen.has(sanitizeUserText(it.text))) break;   // committed, and so is everything before it
      out.unshift(it);
    }
    return out;
  }

  // ---- cache (tail-diff, ≤1/s, event-driven) ----
  private cacheable() { return !!this.id && !this.id.startsWith("pending-") && !this.id.startsWith("new-"); }
  private scheduleCache() {
    if (!this.cacheable() || this.cacheTimer) return;
    const since = Date.now() - this.lastWrite;
    const run = () => { this.cacheTimer = null; this.lastWrite = Date.now(); this.writeCache(); };
    if (since >= 1000) run(); else this.cacheTimer = setTimeout(run, 1000 - since);
  }
  // After a load: once the chat is on screen, not while it is drawn.
  private saveSoon() { if (this.cacheable() && !this.cacheTimer) this.cacheTimer = setTimeout(() => { this.cacheTimer = null; this.lastWrite = Date.now(); this.writeCache(); }, 1500); }
  flushCache() { if (this.cacheTimer) { clearTimeout(this.cacheTimer); this.cacheTimer = null; } if (this.cacheable()) { this.lastWrite = Date.now(); this.writeCache(); } }
  private writeCache() {
    const its = this.items; if (!its.length) return;
    const prev = this.cachedItems, n = Math.min(prev.length, its.length);
    let i = 0; while (i < n && its[i] === prev[i]) i++;
    this.cachedItems = its;
    // "" means "no trustworthy cursor": the next reader (this app, the prewarm, or the service worker)
    // does one full fetch and re-establishes it, rather than folding a delta onto items that already
    // contain it.
    void offline.saveConvItems(this.id, its, i, { busy: this.busy, cwd: this.cwd, live: this.busy, cur: this.evDirty ? "" : this.cur });
  }

  teardown() { this.disconnect(); this.flushCache(); this.subs.clear(); }
  abandon() { this.disconnect(); if (this.cacheTimer) { clearTimeout(this.cacheTimer); this.cacheTimer = null; } this.subs.clear(); } // replaced by another store for the same id: write nothing, its cache entry belongs to that one now
}

class ConvManager {
  stores = new Map<string, ConvStore>();
  hooks: StoreHooks | null = null;
  private CAP = 20; // in-memory stores kept for instant switching; idle ones past this are evicted
  ensure(id: string): ConvStore { let s = this.stores.get(id); if (!s) { s = new ConvStore(id, this); this.stores.set(id, s); } s.touched = Date.now(); return s; }
  get(id: string) { return this.stores.get(id); }
  rebind(store: ConvStore, newId: string) {
    if (store.id === newId) return;
    // The status poll can see a new chat's real id before this store learns it and open a background
    // store for it. Overwriting that entry orphaned it with its EventSource still open, reconnecting
    // forever with nothing able to close it. Close it before taking its place.
    const other = this.stores.get(newId);
    if (other && other !== store) other.abandon();
    this.stores.delete(store.id);
    this.stores.set(newId, store); store.id = newId; store.hydrated = true; store.signal();
  }
  // The local store holding a chat that was STARTED offline. It has no server id yet (new-/pending-),
  // so a drained queue item can only be matched back to it by the text of the turn it is waiting on.
  findQueuedNewChat(text: string): ConvStore | undefined {
    const clean = sanitizeUserText(text);
    for (const s of this.stores.values()) {
      if (!s.id.startsWith("new-") && !s.id.startsWith("pending-")) continue;
      if (s.sendState !== "queued") continue;
      if (s.items.some((it) => it.kind === "user" && sanitizeUserText(it.text) === clean)) return s;
    }
    return undefined;
  }
  // Background pool: keep busy, non-active conversations streaming into cache, capped by bandwidth.
  reconcileBackground(statuses: Record<string, { busy: boolean }>, activeId: string | null, budget: number) {
    const busyIds = Object.keys(statuses).filter((id) => statuses[id]?.busy && id !== activeId && !id.startsWith("pending-"));
    const want = new Set(budget > 0 ? busyIds.slice(0, budget) : []);
    for (const id of want) { const s = this.ensure(id); if (!s.connected) { s.connect(true); void this.seed(s); } }
    for (const [id, s] of this.stores) { if (id !== activeId && s.connected && !want.has(id)) s.disconnect(); }
    this.evict(activeId);
  }
  // What a chat holds already, before something is added to a store nobody opened: else the cache would keep only that.
  async fill(s: ConvStore) {
    if (s.hydrated || s.items.length) return;
    const cached = await offline.getConv(s.id).catch(() => null);
    if (cached && !s.hydrated && !s.items.length) s.hydrate(cached.items, { busy: cached.busy, cwd: cached.cwd, cur: cached.cur });
    else await this.seed(s);
  }
  private async seed(s: ConvStore) {
    if (s.hydrated || s.items.length) return;
    try { const d = await api.conversation(s.id); s.adoptModel(d); if (!s.hydrated && !s.items.length) s.hydrate((d.events || []).reduce((a: Item[], e: AppEvent) => applyEvent(a, e), [] as Item[]), { busy: d.busy, cwd: d.cwd }); } catch { /* live events still build it */ }
  }
  private evict(activeId: string | null) {
    if (this.stores.size <= this.CAP) return;
    const drop = [...this.stores.values()].filter((s) => s.id !== activeId && !s.connected && !s.busy).sort((a, b) => a.touched - b.touched);
    let over = this.stores.size - this.CAP;
    for (const s of drop) { if (over-- <= 0) break; s.teardown(); this.stores.delete(s.id); }
  }
  closeAll() { for (const s of this.stores.values()) s.teardown(); }
}
const manager = new ConvManager();
const nav = createNav(history);
// #endregion

// #region small components
// Rough token estimate for a tool (its call args + returned result). The SDK doesn't attribute
// tokens per tool, but tool RESULTS are what fill the context, so ~chars/4 gives a useful sense of
// which tools are expensive. Clearly labelled "~".
function estToolTokens(it: Extract<Item, { kind: "tool" }>): number {
  let n = 0;
  try { n += (contentToText(it.input) || "").length; } catch { /* */ }
  try { if (it.result !== undefined) n += (contentToText(it.result) || "").length; } catch { /* */ }
  return Math.round(n / 4);
}

/**
 * Render a shop tool's result as a gallery, or null if it has no cards.
 *
 * The tool card is still reachable underneath: a gallery shows the listings,
 * and anyone wanting the raw text can open the collapsed original.
 */
function shopGalleries(it: Extract<Item, { kind: "tool" }>) {
  if (it.result === undefined || it.isError) return null;
  if (!/^mcp__shop__|^shop__/.test(it.name)) return null;
  let raw = "";
  try { raw = contentToText(it.result) || ""; } catch { return null; }
  if (!raw.includes("```shop-cards")) return null;
  const { payloads } = extractShopCards(raw);
  if (!payloads.length) return null;
  return (
    <>
      {payloads.map((p, k) => <ShopGallery key={k} payload={p} />)}
      <ToolCard it={it} />
    </>
  );
}

function ToolCard({ it }: { it: Extract<Item, { kind: "tool" }> }) {
  const [open, setOpen] = useState(false);
  const summary = useMemo(() => {
    const inp: any = it.input || {};
    const pretty = toolDisplay(it.name, inp);
    if (pretty) return pretty.summary;
    if (it.name === "Bash") return inp.command || "";
    if (inp.file_path) return inp.file_path;
    if (inp.path) return inp.path;
    if (inp.pattern) return inp.pattern;
    try { return JSON.stringify(inp).slice(0, 120); } catch { return ""; }
  }, [it]);
  const est = it.result !== undefined ? estToolTokens(it) : 0;
  return (
    <div className="tool">
      <button className={"tool-head" + (open ? " open" : "")} onClick={() => setOpen((o) => !o)}>
        <svg className="chev" width="12" height="12" viewBox="0 0 24 24" fill="none"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
        {(() => { const d = toolDisplay(it.name, it.input); return <span className={"tname" + (d ? " tname-pretty" : "")}>{d?.label ?? it.name}</span>; })()}
        <span className={"tsum" + (it.isError ? " terr" : "")}>{summary}</span>
        {est > 0 && <span className="tool-tok" title="Estimated tokens (call + result)">~{fmtTokens(est)} tokens</span>}
        {it.result === undefined && <span className="typing"><span></span><span></span><span></span></span>}
      </button>
      {open && (
        <div className="tool-body">
          <div className="tool-label">Input</div>
          <pre>{contentToText(it.input)}</pre>
          {it.result !== undefined && (<><div className="tool-label">Output{it.isError ? " (error)" : ""}</div><pre>{contentToText(it.result)}</pre></>)}
        </div>
      )}
    </div>
  );
}

// A run of consecutive tool uses, collapsed into one accordion: "Used N tools · ~Xk tokens" (counts
// up live). Open it to see each tool card. Single tools render on their own (no accordion).
// A run of back-to-back tool calls collapsed into one row: "Used N tools · ~Xk tokens". Open it to
// see each call.
function ToolGroup({ entries, live, render }: { entries: { it: Item; i: number }[]; live: boolean; render: (i: number) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const tools = entries.filter((e) => e.it.kind === "tool").map((e) => e.it as Extract<Item, { kind: "tool" }>);
  const n = tools.length;
  const est = tools.reduce((a, it) => a + estToolTokens(it), 0);
  return (
    <div className={"tool-group" + (open ? " open" : "")}>
      <button className="tool-group-head" onClick={() => setOpen((o) => !o)}>
        <svg className="chev" width="12" height="12" viewBox="0 0 24 24" fill="none"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
        <span className="tg-label">{live ? `Using ${n} tool${n === 1 ? "" : "s"}…` : `Used ${n} tool${n === 1 ? "" : "s"}`}</span>
        {est > 0 && <span className="tg-tok" title="Estimated total tokens across these tools">~{fmtTokens(est)} tokens</span>}
      </button>
      {open && <div className="tool-group-body">{entries.map((e) => <React.Fragment key={e.i}>{render(e.i)}</React.Fragment>)}</div>}
    </div>
  );
}

// Rewrite local file references Claude produces (images it wrote, files it saved) to the download
// route so they preview inline / are downloadable. Remote (http/data/blob) URLs are left alone.
function rewriteLocalRefs(html: string, convId: string | null): string {
  const dl = (p: string) => `/app/api/download?id=${encodeURIComponent(convId || "")}&path=${encodeURIComponent(p)}`;
  return html
    .replace(/<img([^>]*?)\ssrc="([^"]+)"([^>]*)>/g, (m, pre, src, post) => /^(https?:|data:|blob:|\/app\/api\/)/i.test(src) ? `<img${pre} src="${src}"${post} loading="lazy">` : `<img${pre} src="${dl(src)}"${post} loading="lazy">`)
    .replace(/<a([^>]*?)\shref="([^"]+)"([^>]*)>/g, (m, pre, href, post) => {
      if (/^https?:/i.test(href)) return `<a${pre} href="${href}"${post} target="_blank" rel="noreferrer noopener">`; // external -> new tab, keep the chat open
      if (/^(mailto:|tel:|#|\/app\/api\/)/i.test(href)) return m; // mail/anchor/download handled elsewhere
      return `<a${pre} href="${dl(href)}"${post} target="_blank" rel="noreferrer" download>`; // local file
    });
}

function Assistant({ text, convId }: { text: string; convId?: string | null }) {
  const html = useMemo(() => { const { text: pre, restore } = extractMath(text || ""); return rewriteLocalRefs(restore(marked.parse(pre) as string), convId ?? null); }, [text, convId]);
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
}

// Context-window gauge (like the real Claude app): a donut of how full the context is, green→amber
// →red, click to compact. Sits in the topbar next to the model picker.
function ContextRing({ pct, total, max, onCompact, busy, estimated }: { pct: number; total: number; max: number; onCompact: () => void; busy: boolean; estimated?: boolean }) {
  const p = Math.max(0, Math.min(100, Math.round(pct)));
  const r = 9, C = 2 * Math.PI * r;
  const color = p >= 80 ? "var(--error, #EF4444)" : p >= 50 ? "var(--warning, #F59E0B)" : "var(--success, #10B981)";
  return (
    <button className={"ctx-ring" + (estimated ? " est" : "")} onClick={onCompact} disabled={busy || estimated} title={`Context ${estimated ? "~" : ""}${p}% full (${(total / 1000).toFixed(0)}k / ${(max / 1000).toFixed(0)}k tokens)${estimated ? " (estimated — send a message for the exact figure)" : p >= 60 ? " — click to compact" : ""}`}>
      <svg width="22" height="22" viewBox="0 0 24 24">
        <circle cx="12" cy="12" r={r} fill="none" stroke="var(--line)" strokeWidth="3" />
        <circle cx="12" cy="12" r={r} fill="none" stroke={color} strokeWidth="3" strokeLinecap="round" strokeDasharray={C} strokeDashoffset={C * (1 - p / 100)} transform="rotate(-90 12 12)" />
      </svg>
      <span className="ctx-pct">{p}%</span>
    </button>
  );
}

// Human "resets in 3h 12m" from an ISO reset timestamp.
function fmtResetIn(iso?: string | null): string {
  if (!iso) return "";
  const t = Date.parse(iso); if (!t) return "";
  const ms = t - Date.now(); if (ms <= 0) return "now";
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60), r = m % 60;
  if (h < 24) return r ? `${h}h ${r}m` : `${h}h`;
  const d = Math.floor(h / 24), hr = h % 24;
  return hr ? `${d}d ${hr}h` : `${d}d`;
}

// Subscription session-limit chip: how much of the claude.ai 5-hour rate-limit window is used, plus
// when it resets. Colour is status-only feedback (amber ≥80%, red ≥95%). Weekly window in the tooltip.
const PENDING_TIP = "Applies from your next message";

// #region reauth card (a chat whose plan token died and could not be renewed: sign in again, same plan)
/** Sign-in card in the chat: log in (new tab), paste the code. The same account keeps its plan id, so the chat stays on the plan. */
function ReauthCard({ name, provider }: { name: string; provider?: string }) {
  const [link, setLink] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (req: () => Promise<any>, ok: (d: any) => void) => {
    setBusy(true); setErr(null);
    try { const d = await req(); if (d?.error) setErr(d.error); else ok(d); }
    catch (e) { console.error("[reauth]", e); setErr(SIGNIN_FAILED); }
    setBusy(false);
  };
  const [device, setDevice] = useState<Device | null>(null);
  useSigninPoll(!!device?.wait, (d) => {
    setDevice(null);
    if (d.added) setDone(true); else { setLink(null); setErr(d.error ?? SIGNIN_FAILED); }
  });
  const login = () => {
    const tab = window.open("", "_blank");
    void run(() => api.planPost("/signin", provider ? { provider } : {}).then((d) => { if (d?.error) tab?.close(); return d; }), (d) => {
      if (tab) { tab.opener = null; tab.location.href = d.url; }
      setLink(d.url); setDevice({ userCode: d.userCode, wait: d.wait });
    });
  };
  const submit = () => void run(() => api.planPost("/signin/code", { code: code.trim() }).then((d) => { if (d?.error) { setLink(null); setCode(""); } return d; }), () => setDone(true));
  return (
    <div className="notice notice-error">
      <span className="notice-ic">!</span>
      <span className="notice-text">
        {name} sign-in expired
        {done ? <> · Signed in</> : !link ? (
          <> <button className="settings-select" disabled={busy} onClick={login}>{busy ? "Opening" : "Log in"}</button></>
        ) : device?.wait ? (
          <> {device.userCode && <code className="device-code">{device.userCode}</code>} <a href={link} target="_blank" rel="noreferrer">Sign-in page</a></>
        ) : (
          <> {device?.userCode && <code className="device-code">{device.userCode}</code>} <input className="settings-select" value={code} autoComplete="off" spellCheck={false} autoFocus disabled={busy} aria-label="Code" onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && code.trim()) submit(); }} />
          {" "}<button className="settings-select" disabled={busy || !code.trim()} onClick={submit}>{busy ? "Checking" : "Submit"}</button>
          {" "}<a href={link} target="_blank" rel="noreferrer">Sign-in page</a></>
        )}
        {err ? ` · ${err}` : ""}
      </span>
    </div>
  );
}
// #endregion

// #region ration card (a provider message the ration refused, on the owner's server)
function RationCard({ it }: { it: Extract<Item, { kind: "ration" }> }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const bypass = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await api.rationBypass({ provider: it.provider, model: it.model });
      if (r.error) setErr(r.error); else resendRefused?.(it);
    } catch (e) { console.error("[ration] bypass", e); setErr("Bypass failed"); }
    setBusy(false);
  };
  return (
    <div className="notice notice-error">
      <span className="notice-ic">!</span>
      <span className="notice-text">
        {it.text} <button className="settings-select" disabled={busy} onClick={() => void bypass()}>Bypass</button>
        {err ? ` · ${err}` : ""}
      </span>
    </div>
  );
}
// #endregion

// #region plan (the person's plans and the connect-your-plan sign-in, state from /app/api/plan)
type PlanEntry = { id: string; label: string; login?: boolean };
type ProviderPlanInfo = { id: string; label: string; plans: PlanEntry[]; plan: string; signin?: boolean; error?: string };
type ModelError = { provider: string; label: string; error: string; icon?: string };
type PlanInfo = { plans: PlanEntry[]; plan: string; signin?: "flow" | "token"; providers?: ProviderPlanInfo[] };
const SIGNIN_FAILED = "Sign-in failed";

/** One connected plan: its name, editable in place (saved on Enter or leaving the field), and Disconnect. One signed out also has Log in, for that same plan. */
function PlanRow({ plan, provider, busy, onRename, onDisconnect, onSignIn }: { plan: PlanEntry; provider?: string; busy: boolean; onRename: (id: string, name: string) => void; onDisconnect: (id: string) => void; onSignIn?: () => void }) { // onSignIn: absent where a pasted token is the way in
  const [draft, setDraft] = useState(plan.label);
  useEffect(() => setDraft(plan.label), [plan.label]);
  const save = () => { const n = draft.trim(); if (n && n !== plan.label) onRename(plan.id, n); else setDraft(plan.label); };
  return (
    <div className="settings-row settings-plan">
      <input className="settings-select settings-name" value={draft} maxLength={40} autoComplete="off" spellCheck={false} disabled={busy} aria-label="Plan name"
        onChange={(e) => setDraft(e.target.value)} onBlur={save} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
      {provider && <span className="settings-row-desc">{provider}</span>}
      {plan.login === false && <span className="settings-row-desc">Sign in again</span>}
      {plan.login === false && onSignIn && <button className="settings-select" disabled={busy} onClick={onSignIn}>Log in</button>}
      <button className="settings-select" disabled={busy} onClick={() => onDisconnect(plan.id)}>Disconnect</button>
    </div>
  );
}

/** The plans setting: each connected plan (rename, disconnect), and connecting another: sign-in link, then code, then a name. */
type Device = { userCode?: string; wait?: boolean };
/** Asks how a sign-in with no pasted code stands, until it is done or refused. */
function useSigninPoll(on: boolean, done: (d: { added?: string; renewed?: boolean; error?: string }) => void) {
  const cb = useRef(done);
  cb.current = done;
  useEffect(() => {
    if (!on) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      let d: { pending?: boolean; added?: string; renewed?: boolean; error?: string } = { pending: true };
      try { d = await fetch("/app/api/plan/signin").then((r) => r.json()); }
      catch (e) { console.error("[signin]", e); } // a dropped request: ask again
      if (stop) return;
      if (d.pending) timer = setTimeout(ask, 2000); else cb.current(d);
    };
    timer = setTimeout(ask, 2000);
    return () => { stop = true; clearTimeout(timer); };
  }, [on]);
}
type SetupRow = { id: string; label: string; model: { id: string; label: string }; needed: boolean };
// The first pick of a provider's model: its own instruction files do not exist yet (provider-setup.ts).
// Closing it answers nothing: it shows again next time. The wording is the owner's.
function ProviderSetup({ row, first, busy, onAnswer, onClose }: { row: SetupRow; first: boolean; busy: boolean; onAnswer: (a: "skip" | "start") => void; onClose: () => void }) {
  useBackEntry(onClose);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const title = `${row.label} instructions`;
  return (
    <div className="modal-scrim" onClick={onClose}>
      <div className="modal handoff-modal setup-modal" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">{title}</div>
        <p>{first && `You have not used a ${row.label} model before. `}Memory is shared between families, so {row.label} reads and writes in the same place as Claude.</p>
        <p>However, each family works in its own way, so each has its own rules and hooks.</p>
        <p>Would you like to start a {row.model.label} chat to read Claude's rules and write its own?</p>
        <div className="handoff-actions">
          <button disabled={busy} onClick={() => onAnswer("skip")}>Skip</button>
          <button className="primary" autoFocus disabled={busy} onClick={() => onAnswer("start")}>Start</button>
        </div>
      </div>
    </div>
  );
}
type SigninTarget = { id: string; provider: string }; // the existing plan a sign-in is for
function PlanSettings({ info, setInfo, connect, connectPlan, onSetup }: { info: PlanInfo | null; setInfo: (p: PlanInfo) => void; connect?: string; connectPlan?: string; onSetup: (row: SetupRow) => void }) { // connect: the provider a person was just sent here to connect; connectPlan: the plan of it that has no login
  const [setups, setSetups] = useState<SetupRow[]>([]);
  useEffect(() => { api.setups().then((d) => setSetups(d.providers ?? [])).catch((e) => console.error("[setup]", e)); }, []);
  const [tok, setTok] = useState("");
  const [code, setCode] = useState("");
  const [link, setLink] = useState<string | null>(null);
  const [device, setDevice] = useState<Device | null>(null); // a sign-in with nothing to paste back
  const [blocked, setBlocked] = useState(false); // the browser refused the new tab: the code row offers the link
  const [added, setAdded] = useState<string | null>(null); // id of the plan just connected, while it is being named
  const [name, setName] = useState("");
  const [picked, setPicked] = useState(""); // the provider a new plan is for
  const [target, setTarget] = useState<SigninTarget | null>(null); // set by a row's Log in, and kept so a refused try is repeated for the same plan
  const had = useRef<PlanEntry[]>([]); // the plans from before the sign-in: the poll may already list its result
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useSigninPoll(!!device?.wait, (d) => {
    setDevice(null);
    if (d.added) connectedNow(d as PlanInfo & { added: string; renewed?: boolean }); else { setLink(null); setErr(d.error ?? SIGNIN_FAILED); }
  });
  if (!info || !info.signin) return null;
  const others = (info.providers ?? []).filter((p) => p.signin);
  const choices = [{ id: "claude", label: "Claude" }, ...others];
  const provider = [picked, connect].find((id) => choices.some((p) => p.id === id)) || "claude";
  const named = others.length > 0; // rows say whose plan they are once there is more than one provider
  const every: (PlanEntry & { provider?: string; providerId: string })[] = [...info.plans.map((p) => ({ ...p, provider: named ? "Claude" : undefined, providerId: "claude" })), ...others.flatMap((o) => o.plans.map((p) => ({ ...p, provider: o.label, providerId: o.id })))];
  const connected = every.filter((p) => p.id !== "shared" && p.id !== added);
  /** Runs one plan request; a body with `error` or a network failure leaves the plans unchanged and shows the message. */
  const run = async (req: () => Promise<any>, ok: (d: any) => void) => {
    setBusy(true); setErr(null);
    try {
      const d = await req();
      if (d?.error) setErr(d.error); else ok(d);
    } catch { setErr(SIGNIN_FAILED); }
    setBusy(false);
  };
  const reset = () => { setTok(""); setCode(""); setLink(null); setDevice(null); setAdded(null); setName(""); setErr(null); setPicked(""); setTarget(null); };
  /** A sign-in worked. A new plan is under a default name: show the name step for it. A renewed one keeps its name. */
  const connectedNow = (d: PlanInfo & { added: string; renewed?: boolean }) => {
    setInfo({ plans: d.plans, plan: d.plan, signin: d.signin, providers: d.providers });
    if (renewedSignin(had.current, d)) { reset(); return; }
    setTok(""); setCode(""); setLink(null); setDevice(null); setTarget(null); setAdded(d.added); setName("");
  };
  // The plan the sign-in is for: the row's, else the one the person was sent here for, while its provider is the one picked.
  const aim: SigninTarget | null = target ?? (connectPlan && provider === connect ? { id: connectPlan, provider } : null);
  const aimed = aim ? every.find((p) => p.id === aim.id) : undefined;
  const line = aimed ? (aimed.login === false ? aimed.label : null) : connect ? `Connect a ${choices.find((c) => c.id === connect)?.label} plan` : null;
  const addedLabel = every.find((x) => x.id === added)?.label;
  const saveName = () => {
    const n = name.trim();
    if (!added || !n || n === addedLabel) { reset(); return; }
    void run(() => api.planRename(added, n), (d) => { setInfo(d); reset(); });
  };
  /** Sends the pasted code. A refusal ends that sign-in on the server, so the steps go back to the start. */
  const submitCode = () => void run(() => api.planPost("/signin/code", { code: code.trim() }).then((d) => { if (d?.error) { setLink(null); setCode(""); } return d; }), connectedNow);
  /** Opens the authorization page in a new tab. The tab is opened in the click itself so the browser allows it, then pointed at the link. */
  const login = (to: SigninTarget | null) => {
    const tab = window.open("", "_blank");
    const p = to?.provider ?? provider;
    had.current = every;
    void run(() => api.planPost("/signin", { ...(p === "claude" ? {} : { provider: p }), ...(to ? { plan: to.id } : {}) }).then((d) => { if (d?.error) tab?.close(); return d; }), (d) => {
      if (tab) { tab.opener = null; tab.location.href = d.url; }
      setBlocked(!tab); setLink(d.url); setDevice({ userCode: d.userCode, wait: d.wait });
    });
  };
  /** A row's Log in: drops any sign-in under way and starts one for that plan. */
  const loginPlan = (to: SigninTarget) => { reset(); setPicked(to.provider); setTarget(to); login(to); };
  let steps: React.ReactNode;
  if (added) {
    steps = (
      <div className="settings-row">
        <span className="settings-row-main"><span className="settings-row-title">Name</span><span className="settings-row-desc">Connected</span></span>
        <span className="settings-ctl">
          <input className="settings-select" value={name} maxLength={40} autoComplete="off" spellCheck={false} autoFocus disabled={busy} aria-label="Plan name" placeholder={addedLabel}
            onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") saveName(); }} />
          <button className="settings-select" disabled={busy} onClick={saveName}>Save</button>
        </span>
      </div>
    );
  } else if (info.signin === "token" && provider === "claude") {
    steps = (
      <div className="settings-row">
        <span className="settings-row-main"><span className="settings-row-title">Token</span></span>
        <span className="settings-ctl">
          <input className="settings-select" type="password" autoComplete="off" spellCheck={false} value={tok} disabled={busy} onChange={(e) => setTok(e.target.value)} placeholder="sk-ant-oat01-…" aria-label="Token" />
          <button className="settings-select" disabled={busy || !tok.trim()} onClick={() => { had.current = every; void run(() => api.planPost("/token", { token: tok }), connectedNow); }}>{busy ? "Checking" : "Save"}</button>
        </span>
      </div>
    );
  } else if (!link) {
    steps = (
      <div className="settings-row">
        <span className="settings-row-main"><span className="settings-row-title">Sign in</span><span className="settings-row-desc">{provider === "claude" ? "Claude subscription" : `${choices.find((p) => p.id === provider)?.label} plan`}</span></span>
        <button className="settings-select" disabled={busy} onClick={() => login(aimed ? aim : null)}>{busy ? "Opening" : "Log in"}</button>
      </div>
    );
  } else if (device?.wait) {
    steps = (
      <div className="settings-row">
        <span className="settings-row-main"><span className="settings-row-title">{device.userCode ? "Code" : "Sign in"}</span><a className="settings-row-desc" href={link} target="_blank" rel="noreferrer">Sign-in page</a></span>
        <span className="settings-ctl">{device.userCode && <code className="device-code">{device.userCode}</code>}</span>
      </div>
    );
  } else {
    steps = (
      <div className="settings-row">
        <span className="settings-row-main"><span className="settings-row-title">Code</span>{device?.userCode && <code className="device-code">{device.userCode}</code>}{blocked && <a className="settings-row-desc" href={link} target="_blank" rel="noreferrer">Open sign-in page</a>}</span>
        <span className="settings-ctl">
          <input className="settings-select" value={code} autoComplete="off" spellCheck={false} autoFocus disabled={busy} onChange={(e) => setCode(e.target.value)} aria-label="Code"
            onKeyDown={(e) => { if (e.key === "Enter" && code.trim()) submitCode(); }} />
          <button className="settings-select" disabled={busy || !code.trim()} onClick={submitCode}>{busy ? "Checking" : "Submit"}</button>
        </span>
      </div>
    );
  }
  return (
    <>
      {(connected.length > 0 || setups.length > 0 || others.some((o) => o.error)) && <div className="settings-section">Plans</div>}
      {others.filter((o) => o.error).map((o) => (
        <div className="settings-row" key={o.id}><span className="settings-row-main"><span className="settings-row-title">{o.label} · Shared</span><span className="settings-row-desc">{o.error}</span></span></div>
      ))}
      {connected.map((p) => (
        <PlanRow key={p.id} plan={p} provider={p.provider} busy={busy}
          onRename={(id, n) => void run(() => api.planRename(id, n), (d) => setInfo(d))}
          onDisconnect={(id) => void run(() => api.planDisconnect(id), (d) => setInfo(d))}
          onSignIn={p.providerId === "claude" && info.signin === "token" ? undefined : () => loginPlan({ id: p.id, provider: p.providerId })} />
      ))}
      {setups.map((o) => (
        <div className="settings-row" key={"setup-" + o.id}>
          <span className="settings-row-main"><span className="settings-row-title">{o.label}</span></span>
          <button className="settings-select" aria-label={`${o.label} setup`} onClick={() => onSetup(o)}>Setup</button>
        </div>
      ))}
      <div className="settings-section">Connect a plan</div>
      {line && <div className="settings-row"><span className="settings-row-desc settings-row-err">{line}</span></div>}
      {!added && !link && choices.length > 1 && (
        <div className="settings-row">
          <span className="settings-row-main"><span className="settings-row-title">Provider</span></span>
          <select className="settings-select" value={provider} disabled={busy} aria-label="Provider" onChange={(e) => { setPicked(e.target.value); setTarget(null); setErr(null); }}>
            {choices.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
          </select>
        </div>
      )}
      {steps}
      {err && <div className="settings-row"><span className="settings-row-desc settings-row-err">{err}</span></div>}
    </>
  );
}
// #endregion

// #region ration bar (weekly-limit ration, state from /app/api/ration)
type RationState = { tracks?: RationTracks };

/** One ration progress bar: filled part is used / allowance; a connected plan shows its name with no fill. */
function RationTrackBar({ track, name, own }: { track: RationTrack; name: string; own: string | null }) {
  const spent = !own && track.spent;
  const frac = own !== null || !track.allowance ? 0 : Math.min(1, Math.max(0, track.used / track.allowance));
  const label = own !== null ? own : (spent ? `${name} spent` : `${name} ${track.remaining.toFixed(2)}% left`) + (track.nextAtLabel ? ` · next at ${track.nextAtLabel}` : "");
  return (
    <div className={"ration-bar" + (spent ? " spent" : "") + (own !== null ? " own" : "")} role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(frac * 100)}>
      <div className="ration-fill" style={{ width: `${spent ? 100 : frac * 100}%` }} />
      <span className="ration-label">{label}</span>
    </div>
  );
}

type PlanUsage = { bypassedUntil?: string; name?: string; fiveHour?: { utilization: number | null; resetsAt: string | null } | null; sevenDay?: { utilization: number | null; resetsAt: string | null } | null; error?: string; pending?: boolean; refreshing?: boolean };
const hhmm = (iso: string | null | undefined): string | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return isNaN(t) ? null : new Intl.DateTimeFormat("en-GB", { timeZone: "America/Detroit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(t);
};
/** A plan's limit windows, polled; a provider plan's also depend on the model. Null plan: nothing to ask. */
function usePlanUsage(plan: string | null, provider?: string, model?: string, asked = 0, working = false): PlanUsage | null { // asked: a change asks again at once; so does the end of a turn (working)
  const [u, setU] = useState<PlanUsage | null>(null);
  const pullRef = useRef<() => void>(() => {});
  useEffect(() => {
    setU(null);
    if (!plan) return;
    const q = new URLSearchParams({ plan, ...(provider ? { provider, model: model ?? "" } : {}) });
    let timer: ReturnType<typeof setTimeout>, live = true;
    // "pending" (no reading yet) or "refreshing" (a newer one is on its way): ask again soon, else every 30 s
    const pull = () => { clearTimeout(timer); return fetch("/app/api/plan/usage?" + q).then((r) => r.json()).catch(() => ({ error: "Plan limits unavailable" })).then((d: PlanUsage) => {
      if (!live) return;
      setU((had) => kept(had, d)); clearTimeout(timer); timer = setTimeout(pull, d.pending || d.refreshing ? 4000 : 30000);
    }); };
    pullRef.current = () => void pull();
    void pull();
    return () => { live = false; clearTimeout(timer); pullRef.current = () => {}; };
  }, [plan, provider, model, asked]);
  useEffect(() => { if (!working) pullRef.current(); }, [working]);
  return u;
}

/** The connected plan's own limits: "Name · 5h NN% · Week NN% · resets HH:MM" (the nearer reset, America/Detroit). */
function PlanLimitsBar({ name, u }: { name: string; u: PlanUsage | null }) {
  const pct = (w?: { utilization: number | null } | null) => (w?.utilization != null ? `${Math.round(w.utilization)}%` : null);
  const resets = [u?.fiveHour?.resetsAt, u?.sevenDay?.resetsAt].filter((x): x is string => !!x).sort((a, b) => Date.parse(a) - Date.parse(b));
  const parts = [name, u?.fiveHour ? `5h ${pct(u.fiveHour) ?? "-"}` : null, u?.sevenDay ? `Week ${pct(u.sevenDay) ?? "-"}` : null, resets.length ? `resets ${hhmm(resets[0])}` : null].filter(Boolean);
  const label = u?.error ? `${name} · ${u.error}` : parts.join(" · ");
  return (
    <div className="ration-bars">
      <div className={"ration-bar own" + (u?.error ? " spent" : "")} role="status" aria-label={name}>
        <span className="ration-label">{label}</span>
      </div>
      {u?.bypassedUntil && <div className="ration-bar own" role="status"><span className="ration-label">Ration bypassed until {hhmm(u.bypassedUntil)}</span></div>}
    </div>
  );
}

/** One bar: the tighter of weekly and (while a Fable model is selected) Fable, only when under RATION_SHOW_BELOW. */
function RationBar({ fableSelected, own }: { fableSelected: boolean; own: string | null }) {
  const [s, setS] = useState<RationState | null>(null);
  useEffect(() => {
    // A failed poll keeps the last good state; only an explicit empty answer clears it.
    const pull = () => api.ration().then((d) => { if (d?.tracks) setS((had) => kept(had, d)); else if (d?.active === false) setS(null); }).catch(() => {});
    pull();
    const t = setInterval(pull, 30000);
    return () => clearInterval(t);
  }, []);
  const pick = pickRationTrack(s?.tracks, fableSelected);
  if (!pick) return null;
  return (
    <div className="ration-bars">
      <RationTrackBar track={pick.track} name={pick.name === "fable" ? "Fable ration" : "Ration"} own={own} />
    </div>
  );
}
// #endregion

// #region usage notes bar (shared plan only, text from public/usage-notes.json)
function UsageNotesBar() {
  const [line, setLine] = useState(() => usageNotesLine(usageNotes, Date.now()));
  useEffect(() => { const t = setInterval(() => setLine(usageNotesLine(usageNotes, Date.now())), 60000); return () => clearInterval(t); }, []);
  if (!line) return null;
  return (
    <div className="ration-bars">
      <div className="ration-bar own notes" role="status" aria-label="Usage notes">
        <span className="ration-label">{line}</span>
      </div>
    </div>
  );
}
// #endregion

const PHONE = "(max-width: 820px)"; // the phone layout, as in styles.css
function useMedia(query: string): boolean {
  return useSyncExternalStore((onChange) => {
    const m = window.matchMedia(query);
    m.addEventListener("change", onChange);
    return () => m.removeEventListener("change", onChange);
  }, () => window.matchMedia(query).matches);
}

// The phone's one dialog for what the desktop footer holds in separate boxes: a select per setting.
type Setting = { label: string; value: string; options: { id: string; label: string }[]; onPick: (id: string) => void };
function ChatSettings({ settings, errors, onClose }: { settings: Setting[]; errors: ModelError[]; onClose: () => void }) {
  useBackEntry(onClose);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="modal-scrim" onClick={onClose}>
      <div className="modal chat-settings" role="dialog" aria-modal="true" aria-label="Chat settings" onClick={(e) => e.stopPropagation()}>
        {settings.map((s) => (
          <label key={s.label}>
            <span>{s.label}</span>
            <select className="settings-select" value={s.value} onChange={(e) => s.onPick(e.target.value)}>
              {s.options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          </label>
        ))}
        {errors.map((e) => <div key={e.provider} className="model-error"><ModelIcon svg={e.icon} />{e.error}</div>)}
        <div className="handoff-actions"><button className="primary" onClick={onClose}>Done</button></div>
      </div>
    </div>
  );
}

function SubscriptionChip({ sub, url }: { sub: Subscription; url?: string }) {
  if (!sub?.available || !sub.fiveHour || sub.fiveHour.utilization == null) return null;
  const u = Math.round(sub.fiveHour.utilization);
  const cls = u >= 95 ? " crit" : u >= 80 ? " warn" : "";
  const resetIn = fmtResetIn(sub.fiveHour.resetsAt);
  const weekU = sub.sevenDay?.utilization != null ? Math.round(sub.sevenDay.utilization) : null;
  const weekReset = fmtResetIn(sub.sevenDay?.resetsAt);
  const title = `Subscription session limit (5-hour window): ${u}% used${resetIn ? `, resets in ${resetIn}` : ""}`
    + (weekU != null ? `\nWeekly limit: ${weekU}% used${weekReset ? `, resets in ${weekReset}` : ""}` : "")
    + "\nOpen the usage dashboard";
  const body = (
    <>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3.5 2" /></svg>
      <span>{u}%</span>
      {resetIn && <i className="sub-reset">{resetIn}</i>}
    </>
  );
  return url
    ? <a className={"sub-chip" + cls} href={url} target="_blank" rel="noreferrer" title={title}>{body}</a>
    : <span className={"sub-chip" + cls} title={title}>{body}</span>;
}

// Shown while a compaction runs (manual click or the /compact turn). The SDK doesn't expose an
// ETA, so this is an elapsed timer + indeterminate progress rather than a fake estimate.
function CompactionBanner({ start }: { start: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(t); }, []);
  const secs = Math.max(0, Math.round((now - start) / 1000));
  return (
    <div className="compact-banner">
      <div className="compact-row">Compacting conversation to free context… <span className="compact-secs">{secs}s</span></div>
      <div className="compact-bar" />
    </div>
  );
}

const DEFAULT_CTX = 200_000; // fallback window for the estimated context gauge
// What the thread renders: reasoning text without its title tag or doubled blank lines
// (thought-text.ts), and a status thought (status-thought.ts) as a message from Claude. The block it
// came from rides along so its thinking time and tokens still count in the turn footer.
const tidied = new WeakMap<Item, Item>(); // cached per source item: memoised rows keep their identity
function tidyThought(it: Item): Item {
  if (it.kind !== "thinking") return it;
  let to = tidied.get(it);
  if (!to) { const text = thoughtText(it.text); to = text === it.text ? it : { ...it, text }; tidied.set(it, to); }
  return to;
}
function showStatusThoughts(items: Item[]): Item[] {
  return promoteStatusThoughts(items.map(tidyThought), (it) => (it.kind === "thinking" ? { kind: "assistant", text: it.text, bid: it.bid, at: it.at, thought: it } : it));
}

// Rough context-token estimate from the loaded transcript (~chars/4), for conversations that aren't
// live in memory so getContextUsage() has no real number yet.
function estimateContextTokens(items: Item[]): number {
  let chars = 0;
  for (const it of items) {
    if (it.kind === "user" || it.kind === "assistant" || it.kind === "thinking") chars += (it.text || "").length;
    else if (it.kind === "tool") { try { chars += JSON.stringify(it.input || "").length + (typeof it.result === "string" ? it.result.length : JSON.stringify(it.result ?? "").length); } catch { /* */ } }
  }
  return Math.round(chars / 4);
}

const fmtDur = (secs: number) => (secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`);
// The single token-count formatter, matching the terminal's usage button (overlay.js fmtCompact):
// millions past ~1M ("1.2M"), thousands below ("42k"), exact under 1k. Used everywhere (5h usage,
// tool-use estimates, thinking, turn footer) so every count reads the same.
const fmtTokens = (n: number) => {
  if (n == null || isNaN(n)) return "";
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1e3) return Math.round(n / 1e3) + "k";
  return String(n);
};

// Sum the thinking time + tokens for the turn that ends at assistant block `i` (walk back to the
// previous user/compact = turn start). Powers the Claude-Code-style summary under the final reply.
function turnThinkingTotals(items: Item[], i: number): { ms: number; tokens: number } | null {
  let start = 0;
  for (let k = i - 1; k >= 0; k--) { if (items[k].kind === "user" || items[k].kind === "compact") { start = k + 1; break; } }
  let ms = 0, tokens = 0, any = false;
  for (let k = start; k <= i; k++) {
    const x = items[k];
    const it = x.kind === "thinking" ? x : x.kind === "assistant" ? x.thought : undefined;
    if (!it) continue;
    any = true;
    if (it.elapsed != null) ms += it.elapsed; else if (it.started) ms += Math.max(0, Date.now() - it.started);
    if (it.tokens) tokens += it.tokens;
  }
  return any ? { ms, tokens } : null;
}

// What the runner is doing when there is nothing streaming to look at: starting the session, waiting
// on the API, inside a tool, retrying an API error, rate-limited, compacting. The old three dots
// covered all of those with one animation, which is why "is it still thinking?" had no answer.
function PhaseLine({ phase, since, detail }: { phase: Phase; since: number; detail?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const secs = since ? Math.max(0, Math.round((now - since) / 1000)) : 0;
  const label = phase === "starting" ? "Starting the session"
    : phase === "waiting" ? "Waiting for the model"
    : phase === "tool" ? `Running ${detail ? (toolDisplay(detail, {})?.label ?? detail) : "a tool"}`
    : phase === "retrying" ? `API error, retrying${detail ? ` (${detail})` : ""}`
    : phase === "limited" ? "Rate limited, waiting for the window to reset"
    : phase === "compacting" ? "Compacting"
    : "";
  if (!label) return null;
  return (
    <div className="msg bubble-assistant">
      <div style={{ display: "flex", alignItems: "center", gap: 10, color: "var(--muted)", fontSize: 13 }}>
        <div className="typing"><span></span><span></span><span></span></div>
        <span>{label}{secs >= 3 ? ` · ${fmtDur(secs)}` : ""}</span>
      </div>
    </div>
  );
}

// Thinking indicator. LIVE: "Thinking… 12s · ~340 tokens" ticking each second. When done we hide
// the standalone indicator (the turn summary under the final reply carries the totals), unless the
// platform actually exposed the reasoning text — then we show that.
// Back-to-back finished thinking blocks (a long one then a 1 s one, as the model resumes after a
// tool result) read as one thought: one row, times added, text joined. Display only: the items keep
// their own indices, which edit and delete address the store by.
type ThinkingItem = Extract<Item, { kind: "thinking" }>;
function thinkingRun(items: Item[], i: number, liveIdx: number): { merged: ThinkingItem; end: number } | null {
  // Finished = anything but the block still streaming (a reloaded chat's blocks carry no duration).
  const done = (k: number) => items[k]?.kind === "thinking" && k !== liveIdx;
  if (!done(i)) return null;
  let j = i;
  const parts: ThinkingItem[] = [];
  while (j < items.length && done(j)) { parts.push(items[j] as ThinkingItem); j++; }
  if (parts.length < 2) return null;
  const timed = parts.filter((p) => p.elapsed != null);
  return {
    merged: {
      ...parts[0],
      text: parts.map((p) => p.text).filter(Boolean).join("\n\n"),
      elapsed: timed.length ? timed.reduce((a, p) => a + (p.elapsed || 0), 0) : undefined, // no duration known: plain "Thought"
      tokens: parts.reduce((a, p) => a + (p.tokens || 0), 0) || undefined,
    },
    end: j,
  };
}

// #region user quote: the person's own words that came with another chat's message (user-quotes.ts)
type UserQuote = { user: string; words: string; context?: string; asked?: boolean; at: number; chat: string; chatId?: string; via?: string[] };
function QuoteBlock({ q, own }: { q: UserQuote; own: string | null }) {
  const at = new Date(q.at), today = at.toDateString() === new Date().toDateString();
  const time = at.toLocaleString("en-GB", { ...(today ? {} : { day: "numeric", month: "short" }), hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return (
    <figure className="user-quote">
      <figcaption>
        {`${q.user} quote · ${time} · `}<ChatName name={q.chat} id={q.chatId} own={own} />
        {q.via && <> · Via {q.via.map((v, n) => <React.Fragment key={n}>{n > 0 && ", "}<ChatName name={v} own={own} /></React.Fragment>)}</>}
      </figcaption>
      {q.context && <div className="user-quote-context"><span>{q.asked ? "Question" : "Chat before"}</span>{q.context}</div>}
      <blockquote>{q.words}</blockquote>
    </figure>
  );
}
// #endregion

// #region notice row (automated and system text): two lines, opens to the whole text
// Another chat's message starts `From chat "name":`; its last line has that chat's id.
function fromChatLine(text: string, full: string, own: string | null): React.ReactNode {
  const m = /^From chat "([^"]+)": /.exec(text);
  if (!m) return text;
  const id = /\[Sent by another chat\.[^\n]*?message_chat, chat "([A-Za-z0-9-]{6,80})"/.exec(full)?.[1];
  // that last line is for the model, and its id and link would show as text: the chip above is the way there
  return <>From chat <ChatName name={m[1]!} id={id} own={own} />: {text.slice(m[0].length).replace(/\s*\[Sent by another chat\.[^\n]*\]$/, "")}</>;
}
function NoticeRow({ it, own }: { it: Extract<Item, { kind: "notice" }>; own: string | null }) {
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  const textRef = useRef<HTMLSpanElement>(null);
  const prefix = it.noticeKind === "peer" ? (it.from ? <><ChatName name={it.from} own={own} />: </> : "Agent: ") : "";
  const suffix = it.status ? ` · ${it.status}` : "";
  const short = it.noticeKind === "task" ? taskLabel(it.text) : it.text;
  const full = it.full ?? it.text;
  // A chevron only where opening shows more: a longer text, or lines the two-line clamp hides.
  const expandable = full !== short || clipped;
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el || open) return;
    const measure = () => setClipped(el.scrollHeight > el.clientHeight + 1);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [short, open]);
  const icon = it.noticeKind === "peer" ? "⇄" : it.noticeKind === "task" ? "⛭" : it.noticeKind === "error" ? "!" : "ⓘ";
  return (
    <div className={"notice notice-" + it.noticeKind + (expandable ? " expandable" : "") + (open ? " open" : "")} title={it.from ? `from ${it.from}` : undefined}
      onClick={expandable && !open ? () => { if (!window.getSelection()?.toString()) setOpen(true); } : undefined}>
      {expandable ? (
        // Open, only this button closes: a click in the text is for selecting it.
        <button className="notice-toggle" aria-expanded={open} onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}>
          <svg className="chev" width="12" height="12" viewBox="0 0 24 24" fill="none"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
          <span className="notice-ic">{icon}</span>
        </button>
      ) : <span className="notice-ic">{icon}</span>}
      <span ref={textRef} className="notice-text">{prefix}{fromChatLine(open ? full : short, full, own)}{suffix}</span>
    </div>
  );
}
// #endregion

function ThinkingCard({ it, isLast, busy }: { it: Extract<Item, { kind: "thinking" }>; isLast: boolean; busy: boolean }) {
  // Live means: last item, no block_end yet, and the conversation is actually busy. Before the third
  // condition a stale block at the end of a dead turn ticked from its start time forever.
  const live = isLast && it.elapsed == null && busy;
  const [now, setNow] = useState(() => Date.now());
  // Live: capped at 4 lines and scrolling. Done: a collapsed "Thought for Xs" row that opens.
  const [open, setOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const trail = useTrail();
  // Summarized thinking does not stream: a block sits empty, then all its text lands in one burst
  // just before the block ends. Showing that text at once meant a four-line box that appeared and
  // collapsed into the "Thought for Xs" row a moment later, before almost every tool call, so the
  // thread flashed. Only reveal live text that has been there 600 ms; a short block goes straight
  // to its row, a long one still shows its capped text while it runs.
  const [showLiveText, setShowLiveText] = useState(false);
  const hasText = !!it.text;
  useEffect(() => {
    if (!live || !hasText || showLiveText) return;
    const t = setTimeout(() => setShowLiveText(true), 600);
    return () => clearTimeout(t);
  }, [live, hasText, showLiveText]);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (live) trail.pin(el, 0); // streaming: keep the newest line in view
  }, [it.text, open, live]);
  useEffect(() => {
    if (!live) return; // only the live block ticks
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);
  if (!live) {
    // finished: only worth showing if the reasoning text is exposed (usually redacted on subscription auth)
    if (!it.text) return null;
    // Done: fold into a tool-style row, "Thought for 12s", that opens to the whole reasoning.
    const secsDone = it.elapsed != null ? Math.max(1, Math.round(it.elapsed / 1000)) : null;
    return (
      <div className={"tool-group think-group" + (open ? " open" : "")}>
        <button className="tool-group-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          <svg className="chev" width="12" height="12" viewBox="0 0 24 24" fill="none"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
          <span className="tg-label">{secsDone != null ? `Thought for ${fmtDur(secsDone)}` : "Thought"}</span>
          {it.tokens ? <span className="tg-tok">~{fmtTokens(it.tokens)} tokens</span> : null}
        </button>
        {open && <div className="tool-group-body think-full">{it.text}</div>}
      </div>
    );
  }
  const secs = it.elapsed != null ? Math.round(it.elapsed / 1000) : it.started ? Math.max(0, Math.round((now - it.started) / 1000)) : null;
  const meta = [secs == null ? "" : fmtDur(secs), it.tokens ? `~${it.tokens} tokens` : ""].filter(Boolean).join(" · ");
  return (
    <div className="thinking-live">
      <span className="think-dots"><span></span><span></span><span></span></span>
      <span className="think-label">Thinking</span>
      {meta && <span className="think-tok">{meta}</span>}
      {it.text && showLiveText && <div ref={bodyRef} className="think-text think-body" onScroll={(e) => trail.scrolled(e.currentTarget)} {...trail.handlers}>{it.text}</div>}
    </div>
  );
}

// A message's id. The client makes it when the message is sent; the server and Claude Code store the
// same value as the transcript entry's uuid, so every message has one id everywhere from the start.
// The device's IANA timezone, sent with every turn so Claude's clock is the user's, not the server's.
function clientTz(): string | undefined {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined; } catch { return undefined; }
}

function newId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// A background task's own name. The SDK reports a finished command as `Background command "X"
// completed (exit code 0)`, which repeats what the status already says; keep X.
function taskLabel(t: string): string {
  const m = /^Background command "([\s\S]*)" (?:completed|failed|was stopped|stopped)[^"]*$/.exec(t || "");
  return m ? m[1] : t;
}

const IMG_RE = /\.(png|jpe?g|gif|webp|bmp|heic|heif|svg|avif)$/i;
// A user turn that carried attachments is stored as "Attached files:\n<path>\n...\n\n<message>".
// Split it back out so image paths render as thumbnails and the typed message shows on its own.
function parseUserText(text: string): { images: string[]; files: string[]; body: string } {
  if (!text.startsWith("Attached files:\n")) return { images: [], files: [], body: sanitizeUserText(text) };
  const rest = text.slice("Attached files:\n".length);
  const nl = rest.indexOf("\n\n");
  const block = nl >= 0 ? rest.slice(0, nl) : rest;
  const body = nl >= 0 ? sanitizeUserText(rest.slice(nl + 2)) : "";
  const paths = block.split("\n").map((s) => s.trim()).filter(Boolean);
  return { images: paths.filter((p) => IMG_RE.test(p)), files: paths.filter((p) => !IMG_RE.test(p)), body };
}

// Inter-agent messages arrive as a raw <cross-session-message from-name="…">…</cross-session-message>
// turn (another Claude session messaging this one). Pull out the sender and the message body so we can
// render a tidy card instead of the raw XML. The harness prose around the tag ("Another Claude session
// sent a message:" / the "this came from another session" note) sits OUTSIDE the tag, so taking the
// inner body drops it. Returns null for an ordinary user turn.
function parseAgentMessage(text: string): { from: string; body: string } | null {
  const m = text.match(/<cross-session-message\b([^>]*)>([\s\S]*?)<\/cross-session-message>/);
  if (!m) return null;
  const name = (m[1] || "").match(/from-name="([^"]*)"/);
  return { from: (name?.[1] || "another session").trim(), body: m[2].trim() };
}

// Google-Messages-style delivery ticks, shown only under the bottom-most turn you sent: one tick while
// sending, two ticks once the server has it, two FILLED (accent) ticks once the agent reads it + starts.
function SendTicks({ state }: { state: ConvStore["sendState"] }) {
  if (!state) return null;
  if (state === "queued") return <span className="ticks queued" title="Waiting to send" aria-label="Waiting to send">🕘</span>;
  if (state === "failed") return <span className="ticks failed" title="Not sent — will retry" aria-label="Not sent">!</span>;
  const dbl = state === "delivered" || state === "read";
  const title = state === "sending" ? "Sending" : state === "delivered" ? "Delivered" : "Read";
  return (
    <span className={"ticks" + (state === "read" ? " read" : "")} title={title} aria-label={title}>
      <svg width={dbl ? 19 : 13} height="12" viewBox={dbl ? "0 0 19 12" : "0 0 13 12"} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M1 6.5L4.3 10L11 2.5" />
        {dbl && <path d="M7 6.5L10.3 10L17 2.5" />}
      </svg>
    </span>
  );
}

// Images and files the user attached: a photo opens in the full-screen viewer, a file is a download
// card. The viewer itself renders at the app root (LightboxHost).
function UserAttachments({ images, files, convId }: { images: string[]; files: string[]; convId: string | null }) {
  if (!images.length && !files.length) return null;
  return (
    <>
      {images.map((p, k) => {
        const src = downloadUrl(convId, p);
        return <img key={k} className="msg-img msg-img-zoom" loading="lazy" src={src} alt="attachment" onClick={(e) => { e.stopPropagation(); openLightbox(src); }} />;
      })}
      {files.map((p, k) => <FileCard key={k} href={downloadUrl(convId, p)} name={p.split("/").pop() || p} />)}
    </>
  );
}

// When a message was written: 24-hour time, with the date when it is not today.
function messageTime(at: number): string {
  const d = new Date(at), now = new Date(), two = (n: number) => String(n).padStart(2, "0"), time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return time;
  return `${d.getDate()} ${d.toLocaleString("en-US", { month: "short" })}${d.getFullYear() === now.getFullYear() ? "" : " " + d.getFullYear()} ${time}`;
}
const MessageTime = ({ at }: { at: number }) => <time dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString(undefined, { dateStyle: "full", timeStyle: "medium", hourCycle: "h23" })}>{messageTime(at)}</time>;

function MessageBlockInner({ items, i, onAnswer, convId, onMenu, onOpenArtifact, sendStatus, reading, busy, note, onSendNow, role }: { items: Item[]; i: number; busy?: boolean; role?: string; note?: string; day?: string; onSendNow?: () => void; onAnswer: (askId: string, answer: string) => void; convId: string | null; onMenu?: (x: number, y: number, text: string, kind: "user" | "assistant", i: number, extra?: { link?: string; code?: string }) => void; onOpenArtifact?: (a: Artifact) => void; sendStatus?: ConvStore["sendState"]; reading?: "generating" | "playing" }) {
  const it = items[i];
  // Read-aloud feedback for THIS message: a "generating voice…" spinner from the tap until the first
  // audio actually plays (Kokoro TTS can take a moment), then a subtle "playing" state until it ends.
  const raPill = reading ? (
    <div className={"ra-status ra-" + reading}>
      {reading === "generating"
        ? <><span className="ra-spin" /> Generating voice…</>
        : <><span className="ra-eq"><i /><i /><i /></span> Playing…</>}
    </div>
  ) : null;
  // Messages stay natively selectable (so you can highlight part of one to copy). The copy/edit
  // menu is therefore RIGHT-CLICK only (desktop); a mobile long-press does OS text selection, not
  // our menu. Conversation rows use the full long-press menu instead (they're not selectable).
  // Desktop: right-click opens the menu, text stays selectable. Touch: a long-press opens it (so
  // read-aloud / copy are reachable on mobile), which needs selection off on the bubble so the hold
  // triggers our menu instead of the OS text-selection popup.
  const menuBind = (text: string, kind: "user" | "assistant"): Record<string, unknown> => {
    if (!onMenu) return {};
    if (IS_TOUCH) return { style: { userSelect: "none", WebkitUserSelect: "none" }, ...longPressBind((x, y, t) => onMenu(x, y, text, kind, i, pressedExtras(t))) };
    return { onContextMenu: (e: React.MouseEvent) => { if (isImageTarget(e.target)) return; e.preventDefault(); onMenu(e.clientX, e.clientY, text, kind, i, pressedExtras(e.target as Element)); } };
  };
  if (it.kind === "user") {
    // A message from another Claude session -> a tidy card, not the raw XML tag.
    const agent = parseAgentMessage(it.text);
    if (agent) {
      return (
        <div className="msg">
          <div className="agent-msg" {...menuBind(agent.body, "user")}>
            <div className="agent-msg-head">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M17 8l4 4-4 4" /><path d="M7 8l-4 4 4 4" /><path d="M14 4l-4 16" /></svg>
              <span><ChatName name={agent.from} own={convId} /></span>
            </div>
            <AssistantContent text={agent.body} convId={convId} onOpenArtifact={onOpenArtifact} v={i} streaming={false} />
          </div>
          {it.at && <div className="msg-time"><MessageTime at={it.at} /></div>}
          {raPill}
        </div>
      );
    }
    const { images, files, body } = parseUserText(it.text);
    return (
      <div className="msg">
        <div className={"bubble-user" + (it.held ? " held" : "")} {...menuBind(body || it.text, "user")}>
          <UserAttachments images={images} files={files} convId={convId} />
          {body && <div className="bubble-user-text">{body}</div>}
        </div>
        {note && <div className="user-note">{note}{it.held && !it.wait && onSendNow && <> <a href="#" onClick={(e) => { e.preventDefault(); onSendNow(); }}>Send now</a></>}</div>}
        {raPill}
        {(it.at || sendStatus) && <div className="msg-time mine">{it.at && <MessageTime at={it.at} />}{sendStatus && <SendTicks state={sendStatus} />}</div>}
      </div>
    );
  }
  if (it.kind === "compact") {
    // After a live compaction we know how long it took and how much context it freed — keep that as a
    // persistent record. Historical/auto compactions (no timing captured) fall back to the plain line.
    if (it.savedTokens || it.durationMs) {
      const bits: string[] = ["Compacted"];
      if (it.durationMs) bits.push(`in ${fmtDur(Math.round(it.durationMs / 1000))}`);
      if (it.savedTokens) bits.push(`· freed ${fmtTokens(it.savedTokens)} tokens`);
      if (it.pctBefore != null && it.pctAfter != null) bits.push(`(${Math.round(it.pctBefore)}% → ${Math.round(it.pctAfter)}% context)`);
      return <div className="compact-div compact-done"><span className="compact-check">✓</span> {bits.join(" ")}</div>;
    }
    return <div className="compact-div">conversation compacted</div>;
  }
  if (it.kind === "ask") return <AskCard it={it} onAnswer={onAnswer} />;
  if (it.kind === "widget") return <WidgetCard it={it} convId={convId} />;
  if (it.kind === "thinking") return <ThinkingCard it={it} isLast={i === items.length - 1} busy={!!busy} />;
  if (it.kind === "tool") {
    if (isAgentTool(it.name, it.input)) return <div data-agent-id={it.id}><AgentToolCard it={it} /></div>;
    // A shopping result draws as a browsable gallery rather than a collapsed
    // accordion of JSON. Falls through to the ordinary card when the result has
    // no cards in it (an error, or a tool that returns prose only).
    const gal = shopGalleries(it);
    if (gal) return gal;
    if (isSpawnTabTool(it.name, it.input)) return <><ToolCard it={it} /><SpawnTabButton it={it} convId={convId} /></>;
    if (isPluginTool(it.name)) { let txt: string | undefined; try { txt = it.result === undefined ? undefined : contentToText(it.result) || ""; } catch { txt = undefined; } return <PluginToolCard name={it.name} input={it.input} result={it.result} resultText={txt} isError={it.isError} convId={convId} fallback={<ToolCard it={it} />} />; }
    return <ToolCard it={it} />;
  }
  if (it.kind === "reauth") return <ReauthCard name={it.name} provider={it.provider} />;
  if (it.kind === "ration") return <RationCard it={it} />;
  if (it.kind === "notice") {
    if (it.noticeKind === "skill") {
      return (
        <div className="skill-card" title={`Skill "${it.text}" loaded`}>
          <span className="skill-ic"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M13 2L3 14h7l-1 8 10-12h-7l1-8z" /></svg></span>
          <span className="skill-text">Loaded skill <b>{it.text}</b></span>
        </div>
      );
    }
    return it.quotes ? <>{it.quotes.map((q, n) => <QuoteBlock key={n} q={q} own={convId} />)}<NoticeRow it={it} own={convId} /></> : <NoticeRow it={it} own={convId} />;
  }
  // assistant — show a role label only when it opens an assistant run
  const prev = items[i - 1];
  const showRole = !prev || prev.kind === "user" || prev.kind === "compact";
  // Turn-final assistant block? Show a Claude-Code-style footer: thinking time + the turn's REAL
  // token usage (output = what Claude generated this turn, from the SDK result message).
  const next = items[i + 1];
  // A status thought that is still the last item of a running turn has its tool call to come.
  const turnFinal = next ? next.kind === "user" || next.kind === "compact" : !(it.thought && busy);
  const think = turnFinal ? turnThinkingTotals(items, i) : null;
  const usage = it.usage;
  const parts: string[] = [];
  // Real run wall-clock from the result (duration_ms); fall back to the measured thinking time.
  const secs = usage?.durationMs ? Math.round(usage.durationMs / 1000) : think ? Math.round(think.ms / 1000) : 0;
  if (secs > 0) parts.push(`Worked for ${fmtDur(secs)}`);
  // Output tokens generated since the last idle (all models), not the visible text only.
  const toks = usage?.output ?? (think ? think.tokens : 0);
  if (toks) parts.push(`${fmtTokens(toks)} output tokens`);
  const summary = turnFinal && parts.length ? parts.join(" · ") : "";
  // Hover: the full picture — output (incl. the exact thinking subset), the context read (mostly
  // cached history, so the big number), the grand total processed, and cost.
  const tip = usage ? `output ${usage.output}${usage.thinking ? ` (thinking ${usage.thinking})` : ""} · context ${usage.context.toLocaleString()} · total ${usage.total.toLocaleString()} · $${usage.costUsd.toFixed(4)}` : undefined;
  const answer = stripLeadingTitle(it.text);
  return (
    <div className="msg bubble-assistant" {...menuBind(answer, "assistant")}>
      {showRole && <div className="role">{it.by || role || "Claude"}</div>}
      <AssistantContent text={answer} convId={convId} onOpenArtifact={onOpenArtifact} v={i} streaming={!next && busy} />
      {raPill}
      {(it.at || summary) && <div className="msg-time">{it.at && <MessageTime at={it.at} />}{it.at && summary && " · "}{summary && <span title={tip}>{summary}</span>}</div>}
    </div>
  );
}

// A long conversation is thousands of blocks. Without this, ANY App re-render (every keystroke in
// the composer, every streamed token) reconciles all of them — that was the "typing appears a word
// at a time" lag. A block only depends on its own item plus its immediate neighbours (role label,
// turn-final footer), so compare exactly those: during streaming only the tail item changes
// identity, so only the tail re-renders. "Last item" is the same as "no next item", so the length of
// the list does not count: comparing it re-rendered every block each time one was added.
const MessageBlock = React.memo(MessageBlockInner, (a, b) => {
  if (a.busy !== b.busy) return false; // a thinking timer's liveness depends on it
  if (a.i !== b.i || a.convId !== b.convId || a.role !== b.role || a.sendStatus !== b.sendStatus || a.reading !== b.reading || a.note !== b.note) return false;
  if (a.onAnswer !== b.onAnswer || a.onMenu !== b.onMenu || a.onOpenArtifact !== b.onOpenArtifact) return false;
  if (a.day !== b.day) return false; // a time gets its date once the day is over
  if (a.items === b.items) return true;
  const i = a.i;
  return a.items[i] === b.items[i] && a.items[i - 1] === b.items[i - 1] && a.items[i + 1] === b.items[i + 1];
});
// #endregion

// The sidebar's open worker lists: the roots opened by hand, and the group of workers with no loaded parent.
const WORKERS_LS = "ct-app-workers-open", ORPHANS_LS = "ct-app-orphans-open";
const loadOpenWorkers = (): Set<string> => { try { const a = JSON.parse(localStorage.getItem(WORKERS_LS) || "[]"); return new Set(Array.isArray(a) ? a.map(String) : []); } catch { return new Set(); } };
const saveOpenWorkers = (s: Set<string>) => { try { localStorage.setItem(WORKERS_LS, JSON.stringify([...s])); } catch { /* */ } };
const loadOrphansOpen = (): boolean => { try { return localStorage.getItem(ORPHANS_LS) === "1"; } catch { return false; } };
const saveOrphansOpen = (open: boolean) => { try { localStorage.setItem(ORPHANS_LS, open ? "1" : "0"); } catch { /* */ } };

function groupLabel(mtime: number): string {
  const d = new Date(mtime), now = new Date();
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = (day(now) - day(d)) / 86400000;
  if (diff <= 0) return "Today";
  if (diff === 1) return "Yesterday";
  if (diff <= 7) return "Previous 7 days";
  if (diff <= 30) return "Previous 30 days";
  return "Older";
}

// How many trailing blocks the thread mounts at first, how many more each scroll-up adds, and how many
// screens before the top it does. Small steps, early: each one is built while the reader still has text above.
const VIS_FIRST = 60;
const VIS_STEP = 30;
const GROW_AHEAD = 2;

// #region thread rows
// The rows of a message list: tool runs in one group, back-to-back thoughts in one row, everything else a
// MessageBlock. The chat's thread and a subagent's transcript are both built here.
type RowsEnv = {
  view: Item[]; busy: boolean; convId: string | null; role?: string;
  onAnswer: (askId: string, answer: string) => void;
  onMenu?: (x: number, y: number, text: string, kind: "user" | "assistant", i: number, extra?: { link?: string; code?: string }) => void;
  onOpenArtifact?: (a: Artifact) => void;
  reading?: { i: number; phase: "generating" | "playing" } | null;
  sending?: ConvStore["sendState"];
  note?: (i: number) => string | undefined;
  onSendNow?: () => void;
  after?: (run: Item[], key: number, nodes: React.ReactNode[]) => void; // what a run of tools leaves under it
};
function threadRows({ view, busy, convId, role, onAnswer, onMenu, onOpenArtifact, reading, sending, note, onSendNow, after }: RowsEnv) {
  // Plain tools collapse into an accordion; subagent/workflow (Task) tools stay standalone (rich activity
  // card); TodoWrite is hidden here (the pinned checklist replaces it). A spawn call stays standalone so its
  // tab button shows. Thinking is not a tool and stays its own row (thinkingRun); so do task lines.
  const isWork = (t: Item) => t.kind === "tool" && !isAgentTool(t.name, t.input) && !isTodoTool(t.name) && !isSpawnTabTool(t.name, t.input);
  let lastUserIdx = -1; for (let k = view.length - 1; k >= 0; k--) if (view[k].kind === "user") { lastUserIdx = k; break; }
  const liveThinkIdx = busy && view[view.length - 1]?.kind === "thinking" ? view.length - 1 : -1; // the block still streaming
  // A task's "started" line once a later line reports how it ended: only the outcome is shown.
  const settled = new Set<number>();
  { const done = new Set<string>();
    for (let k = view.length - 1; k >= 0; k--) { const t = view[k]; if (t.kind !== "notice" || t.noticeKind !== "task") continue;
      const key = taskLabel(t.text); if (t.status && t.status !== "started") done.add(key); else if (done.has(key)) settled.add(k); } }
  const firstCopied = view.findIndex((x) => x.kind === "user" && x.copied);
  const day = new Date().toDateString();
  const build = (from: number, to: number): React.ReactNode[] => {
    const nodes: React.ReactNode[] = [];
    for (let i = from; i < to; i++) {
      const cur = view[i]!;
      if (cur.kind === "tool" && isTodoTool(cur.name)) continue; // pinned checklist replaces the inline card
      if (cur.kind === "notice" && cur.noticeKind === "task" && settled.has(i)) continue; // superseded by its finished line
      if (isWork(cur)) {
        // A run of back-to-back tool calls (a TodoWrite in the middle is hidden, not a break).
        let j = i; const run: { it: Item; i: number }[] = [];
        while (j < view.length) {
          const it = view[j]!;
          if (!isWork(it) && !(it.kind === "tool" && isTodoTool(it.name))) break;
          if (isWork(it)) run.push({ it, i: j });
          j++;
        }
        const live = busy && j === view.length;
        if (run.length >= 2) {
          const render = (k: number) => <MessageBlock items={view} i={k} busy={busy && to === view.length} day={day} role={role} onAnswer={onAnswer} convId={convId} onMenu={onMenu} onOpenArtifact={onOpenArtifact} />;
          nodes.push(<ToolGroup key={"tg" + i} entries={run} live={live} render={render} />);
          after?.(run.map((x) => x.it), i, nodes);
          i = j - 1; continue;
        }
      }
      const tr = thinkingRun(view, i, liveThinkIdx);
      if (tr) { nodes.push(<ThinkingCard key={"th" + i} it={tr.merged} isLast={false} busy={false} />); i = tr.end - 1; continue; }
      if (i === firstCopied) nodes.push(<div key="copied" className="copied-label">Copied</div>);
      nodes.push(<MessageBlock key={i} items={view} i={i} busy={busy && to === view.length} day={day} role={role} onAnswer={onAnswer} convId={convId} onMenu={onMenu} onOpenArtifact={onOpenArtifact} sendStatus={i === lastUserIdx ? sending : null} reading={reading?.i === i ? reading.phase : undefined} note={note?.(i)} onSendNow={onSendNow} />);
      after?.([cur], i, nodes);
    }
    return nodes;
  };
  return { build, settled, lastUserIdx, firstCopied };
}
const foldEvents = (events: unknown[], from: Item[] = []): Item[] => (events as AppEvent[]).reduce((a, e) => applyEvent(a, e), from);

// A subagent's rows: the tail of its transcript in whole chunks, as the chat's thread mounts them.
function SubRows({ items, busy, convId, visible, onMenu, onOpenArtifact, reading }: { items: Item[]; busy: boolean; convId: string | null; visible: number } & Pick<RowsEnv, "onMenu" | "onOpenArtifact" | "reading">) {
  const nodes = useMemo(() => {
    const view = showStatusThoughts(items);
    const starts = chunkStarts(view.length, (i) => view[i]!.kind !== "user" && view[i]!.kind !== "assistant");
    const from = starts[chunkOf(starts, Math.max(0, view.length - visible))] ?? 0;
    return threadRows({ view, busy, convId, onAnswer: noAnswer, onMenu, onOpenArtifact, reading }).build(from, view.length);
  }, [items, busy, convId, visible, onMenu, onOpenArtifact, reading]);
  return <div className="thread">{nodes}</div>;
}
const noAnswer = () => {}; // a subagent asks nothing of the person
// #endregion

// #region thread chunk
// One chunk of the thread (thread-chunks.ts). Far from the screen the browser skips its layout and paint
// (content-visibility), so the cost of a frame does not grow with the length of the chat. The skipped
// chunk stands in with its measured height, so nothing moves when it is drawn again. The last chunk is
// plain: it is the one that changes.
function sizeChunks(els: Iterable<HTMLElement>) {
  const list = [...els];
  for (const el of list) el.style.contentVisibility = "";
  const heights = list.map((el) => el.getBoundingClientRect().height); // read together: one layout
  list.forEach((el, k) => {
    if (el.classList.contains("tail")) return;
    el.style.setProperty("contain-intrinsic-height", `auto ${heights[k]}px`);
    el.style.contentVisibility = "auto";
  });
}
const unsized = new Set<HTMLElement>(); // drawn in this commit; App measures them together
function ThreadChunk({ tail, children }: { tail: boolean; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { const el = ref.current; if (!el) return; unsized.add(el); return () => { unsized.delete(el); }; }, [tail, children]);
  return <div ref={ref} className={"chunk" + (tail ? " tail" : "")}>{children}</div>;
}
// #endregion

// The spawned-work sheet draws a transcript with the same rows. Registered rather than imported because
// they live in this file.
registerTranscriptRenderer(function SheetTranscript({ events, convId }) {
  const items = useMemo(() => foldEvents(events), [events]);
  return <SubRows items={items} busy={false} convId={convId} visible={Number.POSITIVE_INFINITY} />;
});

function App() {
  const [models, setModels] = useState<Model[]>([]);
  const [moreModels, setMoreModels] = useState<Model[]>([]);
  const [otherOpen, setOtherOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [defaultCwd, setDefaultCwd] = useState<string>("");
  const [convs, setConvs] = useState<Conv[]>([]);
  // The visible conversation is a ConvStore (the single owner of its items/SSE/cache); React renders
  // it via useSyncExternalStore and everything below derives from it. Switching = point at another store.
  const [activeStore, setActiveStore] = useState<ConvStore | null>(null);
  const activeStoreRef = useRef<ConvStore | null>(null);
  useEffect(() => { activeStoreRef.current = activeStore; }, [activeStore]);
  const subscribe = useCallback((cb: () => void) => (activeStore ? activeStore.subscribe(cb) : () => {}), [activeStore]);
  useSyncExternalStore(subscribe, () => activeStore?.version ?? 0);
  const items = activeStore ? activeStore.items : EMPTY_ITEMS;
  const activeId = activeStore?.id ?? null;
  const busy = activeStore?.busy ?? false;
  const todos = useMemo(() => latestTodos(items), [items]); // current task checklist (latest TodoWrite), pinned above the composer
  const compacting = activeStore?.compacting ?? false;
  const loadSince = activeStore?.loadSince ?? null, loadFailed = activeStore?.loadFailed ?? "";
  const phase: Phase = activeStore?.phase ?? "idle";
  const phaseSince = activeStore?.phaseSince ?? 0;
  const phaseDetail = activeStore?.phaseDetail;
  // The picker shows what THIS conversation runs on. The stored default only applies to a new chat;
  // switching to a conversation that runs on another model shows that model, and picking one inside a
  // conversation changes that conversation alone.
  const [defaultModel, setDefaultModel] = useState<string>(() => newChatPick());
  const isRealConv = !!activeStore && !activeStore.id.startsWith("new-") && !activeStore.id.startsWith("pending-");
  const rawModel = isRealConv && activeStore!.model ? activeStore!.model : defaultModel;
  const model = canonicalModelId(rawModel, [...models, ...moreModels]);
  // A provider's saved chat can run a model the menu does not offer: still that provider's chat.
  const [unlisted, setUnlisted] = useState<Model | null>(null);
  const modelEntry = [...models, ...moreModels].find((m) => runsModel(m, model)) ?? (unlisted?.id === model ? unlisted : undefined);
  useEffect(() => {
    if (model && models.length && !modelEntry) api.unlistedModel(model).then((d) => { if (d.unlisted) setUnlisted(d.unlisted); }).catch((e) => console.error("[models] unlisted", e));
  }, [model, models, !!modelEntry]);
  const effortNow = modelEntry?.efforts?.find((e) => e.model === model) ?? modelEntry?.efforts?.find((e) => e.id === modelEntry.effort);
  // The effort box: a provider row's own levels (each another model id), or Auto and the levels a Claude model takes.
  const [defaultEffort, setDefaultEffort] = useState<string>(() => localStorage.getItem("ct-app-effort") || "auto");
  const effortRef = useRef(defaultEffort); // what a NEW chat starts on, for stable callbacks
  effortRef.current = defaultEffort;
  const claudeEffort = modelEntry && !modelEntry.provider && modelEntry.supportsEffort ? (isRealConv ? activeStore!.effort ?? "auto" : defaultEffort) : null;
  const effortOptions: { id: string; label: string }[] = claudeEffort
    ? ["auto", ...(modelEntry!.supportedEffortLevels ?? [])].map((id) => ({ id, label: EFFORT_LABELS[id] ?? id }))
    : modelEntry?.efforts ?? [];
  const effortValue = claudeEffort ?? effortNow?.id;
  const effortLabel = effortOptions.find((o) => o.id === effortValue)?.label;
  const roleLabel = modelEntry?.providerLabel; // the name over replies: "Claude" unless a plug-in provider runs this chat
  const modelProvider = modelEntry?.provider; // unset: Claude
  const canRewind = !modelProvider || !!modelEntry?.rewind; // Edit and Delete in the message menu
  // The person's plans and selection (the plan a new chat starts on). A failed poll keeps the last good value.
  const [planInfo, setPlanInfo] = useState<PlanInfo | null>(null);
  // Pending: a prompt is running and the selection differs from what that prompt runs on. With no
  // prompt running the selection is what the next message uses, so nothing is pending.
  const modelPending = busy && isRealConv && !!activeStore!.runModel && canonicalModelId(activeStore!.runModel!, [...models, ...moreModels]) !== model;
  const effortPending = busy && isRealConv && claudeEffort != null && activeStore!.runEffort != null && activeStore!.runEffort !== claudeEffort;
  const [rationAsked, setRationAsked] = useState(0); // a bypass just started: the plan bar asks again
  // The plans of the selected model's provider.
  const providerPlans = modelProvider ? planInfo?.providers?.find((p) => p.id === modelProvider) : undefined;
  const planList: PlanEntry[] = modelProvider ? providerPlans?.plans ?? [] : planInfo?.plans ?? [];
  // The plan the open chat's next message runs on: its own pick, else the selection (new chat, or a chat from before per-chat plans).
  const chatPlanId = isRealConv ? activeStore!.plan : null;
  const activePlan = (chatPlanId && (!modelProvider || planList.some((p) => p.id === chatPlanId)) ? chatPlanId : null) || (modelProvider ? providerPlans?.plan : planInfo?.plan) || "shared";
  const planFlow = modelProvider ? !!providerPlans?.signin : planInfo?.signin === "flow"; // plans are signed in to here (pick.ts)
  const planPending = busy && isRealConv && !!activeStore!.runPlan && activeStore!.runPlan !== activePlan;
  const fableSelected = /fable/i.test(rawModel) || /fable/i.test(model);
  // A provider chat always shows its plan's limits; a Claude chat only on a connected plan (shared has the ration bars).
  const ownPlanLabel = !modelProvider && activePlan === "shared" ? null : planList.find((p) => p.id === activePlan)?.label ?? (activePlan === "shared" ? "Shared" : "Plan");
  const noPlan = !!modelProvider && !!providerPlans && !providerPlans.plans.length; // nothing connected: no limits to show
  const planUsage = usePlanUsage(ownPlanLabel === null || noPlan ? null : activePlan, modelProvider, modelProvider ? model : undefined, rationAsked, busy);
  const [modelError, setModelError] = useState<string | null>(null); // the server refused a model pick
  const [rationRetry, setRationRetry] = useState<{ line: string; provider: string; model: string; run: () => void } | null>(null); // the Bypass button on that line
  const [input, setInput] = useState<string>(() => { try { return loadDraft(new URLSearchParams(location.search).get("c")); } catch { return ""; } });
  const editChipsRef = useRef(false); // the composer chips came from an edited turn (cleared on chat switch)
  const [attachments, setAttachments] = useState<string[]>([]); // upload ids (see uploads.ts)
  const attachmentsRef = useRef<string[]>([]);
  attachmentsRef.current = attachments;
  const uploadSnap = useUploads();
  const chips = attachments.map((id) => uploadSnap.uploads.get(id)).filter((u): u is Upload => !!u);
  const failedChips = chips.some((u) => u.status === "failed");
  const uploadingChips = chips.some((u) => u.status === "uploading");
  const heldHere = [...uploadSnap.helds.values()].filter((h) => h.convKey === (activeStore?.id ?? null)).length;
  const [drawer, setDrawer] = useState(false);
  const [wrappedOpen, setWrappedOpen] = useState<boolean>(() => new URLSearchParams(location.search).get("wrapped") === "1");
  // The map is what the app opens on; a chat is shown over it (landing.ts says which at the start).
  const [chatShown, setChatShown] = useState<boolean>(() => opensChat(location.search, navigator.onLine));
  const chatShownRef = useRef(chatShown);
  chatShownRef.current = chatShown;
  const mapOpen = !chatShown;
  const [mapFocus, setMapFocus] = useState<string | null>(null); // what the map's selection is, as it reports it
  // #region map composer: the composer open over the map (map-composer.tsx)
  const [mapPanel, setMapPanel] = useState<PanelAt | null>(null);
  const mapPanelRef = useRef(mapPanel);
  mapPanelRef.current = mapPanel;
  const newCircle = useRef<string | null>(null); // the project the next new chat starts in
  const draftId = () => activeIdRef.current ?? (newCircle.current ? "circle:" + newCircle.current : null);
  // Once the panel has been used, attached files stay with the chat they were attached to.
  const parkedChips = useRef<Map<string | null, string[]> | null>(null);
  const swapChips = (from: string | null, to: string | null) => {
    const parked = parkedChips.current;
    if (from === to) return;
    if (!parked) { setAttached(from, 0); return; } // they follow to the next chat, as they always have
    parked.set(from, attachmentsRef.current);
    attachmentsRef.current = parked.get(to) ?? [];
    setAttachments(attachmentsRef.current);
  };
  // #endregion
  const [mapFit, setMapFit] = useState(0); // Map pressed on the map: everything in view
  const mapView = useRef<View | null>(null); // where the map stands now
  const [mapAt, setMapAt] = useState<{ view: View; n: number } | null>(null); // where Back or Forward puts it
  // Over the map a chat row in the sidebar flies the map to it (map-row.ts).
  const [mapGo, setMapGo] = useState<{ id: string; n: number; quiet?: boolean; plain?: boolean; row?: string } | null>(null);
  const [mapEnter, setMapEnter] = useState(0);
  // Wrapped: the season's year comes from the server (wrappedSeason in wrapped.ts), as does whether it was already opened or dismissed.
  const [wrappedYear, setWrappedYear] = useState<number | null>(null);
  const [wrapPrompt, setWrapPrompt] = useState(false);
  const [wrapShow, setWrapShow] = useState(false); // the announcement is on screen (it waits for an empty composer)
  const wrapSeenHere = useRef(false); // opened, dismissed or put off on this page: never show the prompt again, even if the POST failed
  const recordWrappedSeen = useCallback((action: "opened" | "dismissed") => {
    wrapSeenHere.current = true;
    setWrapPrompt(false);
    setWrapShow(false);
    fetch("/app/api/wrapped/seen", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) })
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); })
      .catch((e) => console.error("[wrapped] seen not saved:", e));
  }, []);
  useEffect(() => { if (wrappedOpen) recordWrappedSeen("opened"); }, [wrappedOpen, recordWrappedSeen]); // any way of opening it: drawer, prompt, ?wrapped=1
  useEffect(() => {
    let dead = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      try {
        const r = await fetch("/app/api/wrapped/prompt");
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json() as { year: number; inSeason: boolean; ready: boolean; thin: boolean; seen: boolean };
        if (dead) return;
        setWrappedYear(j.year);
        if (!j.inSeason || j.seen || (j.ready && j.thin)) return; // nothing to offer: stop polling
        if (j.ready) { if (!wrapSeenHere.current) setWrapPrompt(true); return; }
      } catch (e) {
        console.error("[wrapped] prompt check failed:", e);
        return;
      }
      if (!dead) timer = setTimeout(check, 60_000); // the scan is still running: look again in a minute
    };
    void check();
    return () => { dead = true; if (timer) clearTimeout(timer); };
  }, []);
  // #region update dialog (updates.ts): after the Wrapped announcement
  const [update, setUpdate] = useState<ReturnType<typeof unseenUpdate>>(null);
  const [updateShow, setUpdateShow] = useState(false);
  useEffect(() => {
    const preview = new URLSearchParams(location.search).get("update") ?? undefined;
    if (preview) { setUpdate(unseenUpdate(updates, null, Date.now(), preview)); return; }
    if (!unseenUpdate(updates, "0", Date.now())) return; // nothing published: nothing to ask
    fetch("/app/api/updates").then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() as Promise<{ seen: string | null }>; })
      .then((d) => setUpdate(unseenUpdate(updates, d.seen, Date.now())))
      .catch((e) => console.error("[updates] seen version not read:", e)); // not shown: it could not be recorded either
  }, []);
  const closeUpdate = useCallback(() => {
    setUpdateShow(false); setUpdate(null);
    if (!update || new URLSearchParams(location.search).get("update")) return; // a preview is not recorded
    fetch("/app/api/updates", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: update.version }) })
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); })
      .catch((e) => console.error("[updates] seen not saved:", e));
  }, [update]);
  // #endregion
  // Never ambush typing: an announcement waits until the composer (and any focused field) holds no text.
  const announce = wrapPrompt ? (wrapShow ? null : setWrapShow) : update && !updateShow && !wrappedOpen ? setUpdateShow : null;
  useEffect(() => {
    if (!announce) return;
    const clear = () => {
      if (taRef.current?.value) return false;
      const a = document.activeElement;
      return !((a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement) && a.value);
    };
    if (clear()) { announce(true); return; }
    const t = setInterval(() => { if (clear()) { clearInterval(t); announce(true); } }, 3000);
    return () => clearInterval(t);
  }, [announce]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [planMenuOpen, setPlanMenuOpen] = useState(false);
  const [effortMenuOpen, setEffortMenuOpen] = useState(false);
  const phone = useMedia(PHONE);
  const [chatSettings, setChatSettings] = useState(false); // the phone's model, effort and plan dialog
  // A press outside the model/plan picker, or Escape, closes whichever menu is open (no mouse on a phone).
  useEffect(() => {
    if (!menuOpen && !planMenuOpen && !effortMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target;
      if (t instanceof Element && t.closest(".model-picker")) return;
      setMenuOpen(false);
      setPlanMenuOpen(false);
      setEffortMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setMenuOpen(false);
      setPlanMenuOpen(false);
      setEffortMenuOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen, planMenuOpen, effortMenuOpen]);
  useEffect(() => {
    const pull = () => api.plan().then((d) => { if (d?.plans) setPlanInfo((had) => kept(had, d)); }).catch(() => {});
    pull();
    const t = setInterval(pull, 30000);
    return () => clearInterval(t);
  }, []);
  const [updateAvail, setUpdateAvail] = useState(false);
  const [favorites, setFavorites] = useState<Set<string>>(() => loadFavsLocal()); // seed from cache so it shows instantly + offline
  const [hasMore, setHasMore] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [connect, setConnect] = useState<string | undefined>(); // Settings opened to connect this provider's plan
  const [connectPlan, setConnectPlan] = useState<string | undefined>(); // and, for a plan with no login, which one
  const [theme, setThemeState] = useState<ThemePref>(loadThemePref);
  const pluginThemes = usePluginThemes();
  const setTheme = useCallback((t: ThemePref) => { setThemeState(t); try { localStorage.setItem(THEME_LS, t); } catch { /* */ } applyTheme(t); }, []);
  useEffect(() => { applyTheme(theme); if (theme !== "system" || !themeMql) return; const on = () => applyTheme("system"); themeMql.addEventListener?.("change", on); return () => themeMql.removeEventListener?.("change", on); }, [theme]);
  const [connOpen, setConnOpen] = useState(false); // Connections: MCP servers, skills, memory, network
  const mcpNeedsAuth = useMcpNeedsAuth(connOpen); // red dot on the Connections buttons
  const connDot = mcpNeedsAuth.length ? " has-dot" : "";
  const connTitle = mcpNeedsAuth.length ? `Connections · sign-in needed: ${mcpNeedsAuth.map((n) => n.split(":").pop()).join(", ")}` : "Connections (MCP servers, skills, memory, network)";
  // null = still checking, so the row shows a neutral state instead of flashing "off" then "on".
  const [pushOn, setPushOn] = useState<boolean | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushErr, setPushErr] = useState<string | null>(null);
  const [context, setContext] = useState<{ percentage: number; total: number; max: number; estimated?: boolean } | null>(null);
  const contextRef = useRef<typeof context>(null); // mirror, so the compact handler can read the pre-compaction context
  useEffect(() => { contextRef.current = context; }, [context]);
  const itemsRef = useRef<Item[]>([]);
  const [usage5h, setUsage5h] = useState<{ output5h: number; url: string } | null>(null);
  const [subscription, setSubscription] = useState<Subscription>(null);
  // Shared subscription session-limit warning toast (5h limit high AND the box is contended).
  const [limitToast, setLimitToast] = useState<{ left: number; resetIn: string; n: number } | null>(null);
  const limitDismissed = useRef(false);
  const [statuses, setStatuses] = useState<Record<string, { busy: boolean; waiting: boolean }>>({});
  const prevStatusesRef = useRef<Record<string, { busy: boolean; waiting: boolean }>>({});
  const [queuedIds, setQueuedIds] = useState<Set<string>>(new Set());
  const lastReadRef = useRef<Record<string, number>>(loadLastRead());
  const [readTick, setReadTick] = useState(0); // bump to re-render unread dots after marking read
  const [msgMenu, setMsgMenu] = useState<{ x: number; y: number; text: string; kind: "user" | "assistant"; i: number; link?: string; code?: string; readOnly?: boolean } | null>(null);
  // Editing a past user turn: its item index + original text. Set by the message "Edit" action;
  // on submit the turn is rewound-and-rerun (full rollback) instead of appended as a new turn.
  const [editing, setEditing] = useState<{ uuid: string; orig: string } | null>(null); // the message being edited, by id
  // Why an in-flight edit could not be applied. An edit is a server-side rewind, so when it fails the
  // turn must stay in edit mode with the reason shown, never silently fall through to a normal send.
  const [editError, setEditError] = useState<string | null>(null);
  const [convMenu, setConvMenu] = useState<{ x: number; y: number; id: string; title: string; fav: boolean } | null>(null);
  const [speakFinalOnly, setSpeakFinalOnly] = useState(() => { try { return localStorage.getItem("ct-voice-final-only") === "1"; } catch { return false; } });
  const setSpeakFinal = (v: boolean) => { setSpeakFinalOnly(v); try { localStorage.setItem("ct-voice-final-only", v ? "1" : "0"); } catch { /* */ } };
  const [tapToTalk, setTapToTalkState] = useState(() => { try { return localStorage.getItem("ct-voice-ptt") === "1"; } catch { return false; } });
  const setTapToTalk = (v: boolean) => { setTapToTalkState(v); try { localStorage.setItem("ct-voice-ptt", v ? "1" : "0"); } catch { /* */ } };
  const [voiceAvail, setVoiceAvail] = useState(false);
  const [voices, setVoices] = useState<{ id: string; label: string }[]>([]); // available Kokoro voices
  const [ttsVoice, setTtsVoiceState] = useState<string>(() => { try { return localStorage.getItem("ct-voice-name") || ""; } catch { return ""; } });
  const setTtsVoice = (v: string) => { setTtsVoiceState(v); try { localStorage.setItem("ct-voice-name", v); } catch { /* */ } };
  const [dictTidy, setDictTidyState] = useState(() => { try { return localStorage.getItem("ct-dictate-tidy") !== "0"; } catch { return true; } });
  const setDictTidy = (v: boolean) => { setDictTidyState(v); try { localStorage.setItem("ct-dictate-tidy", v ? "1" : "0"); } catch { /* */ } };
  const [voiceOpen, setVoiceOpen] = useState(false);
  // Which message (item index) is being read aloud + whether we're still generating the voice (Kokoro
  // TTS latency) or actually playing it. Drives the per-message "generating voice…" / "playing" pill.
  const [reading, setReading] = useState<{ i: number; phase: "generating" | "playing" } | null>(null);
  const speaking = reading !== null; // a message is being read aloud (long-press -> Read aloud)
  const [search, setSearch] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchTitles, setSearchTitles] = useState<Conv[]>([]);
  const [searchError, setSearchError] = useState("");
  const [indexBuild, setIndexBuild] = useState<number | null>(null); // percent while the server builds its word index
  const [online, setOnline] = useState(typeof navigator === "undefined" ? true : navigator.onLine);
  // navigator.onLine lies on flaky mobile (says "online" with no working link). `reachable` is the
  // truth from an actual 4s request heartbeat: false when requests are failing, which lets the banner
  // show "connection unstable" even while the browser insists it's online.
  const [reachable, setReachable] = useState(true);
  const netMiss = useRef(0);
  const seenConvIds = useRef<Set<string>>(new Set()); // conv ids the status poll has already reacted to, so an unknown one triggers ONE list refresh (new chat from another device) // consecutive failed status polls; the banner needs 2, so a lone blip does not flash "unstable"
  const [queued, setQueued] = useState(0);
  // The side panel: an artifact, the browser or the terminal, one at a time.
  const [side, setSide] = useState<{ artifact: Artifact } | { browser: BrowserView } | { terminal: TerminalView } | null>(null);
  const artifact = side && "artifact" in side ? side.artifact : null, browserView = side && "browser" in side ? side.browser : null;
  const terminalView = side && "terminal" in side ? side.terminal : null;
  const terminalReady = useTerminalReady();
  const setArtifact = useCallback((a: Artifact | null) => setSide(a && { artifact: a }), []);
  // An artifact picked on the chat map: its code is read only now.
  const viewArtifact = useCallback(async (chat: string, key: string): Promise<string | null> => {
    try {
      const res = await fetch(`/app/api/chat-map/artifact?chat=${encodeURIComponent(chat)}&id=${encodeURIComponent(key)}`);
      if (!res.ok) return res.status === 404 ? "Not found" : `HTTP ${res.status}`;
      setArtifact((await res.json()) as Artifact);
      return null;
    } catch (e) { console.error("[chat-map] artifact not read:", e); return (e as Error).message; }
  }, [setArtifact]);
  const browserReady = useBrowserReady();
  const [artifactW, setArtifactW] = useState<number>(() => { const v = Number(localStorage.getItem("ct-artifact-w")); return v >= 360 && v <= 1400 ? v : 560; }); // desktop split panel width (px), draggable + persisted
  const sideRef = useRef(side); sideRef.current = side;
  // A wide window shows the side panel beside the chat panel, as it does beside the page view (260px sidebar,
  // 420px panel, the side panel, 360px of map). A narrower one gives the side panel the chat panel's place.
  const besideFits = useMedia(`(min-width: ${260 + 420 + artifactW + 360}px)`);
  const panelOn = mapOpen && !!mapPanel && !(side && !phone && !besideFits);
  const panelOnRef = useRef(panelOn); panelOnRef.current = panelOn;
  // Sent back: it takes the panel. Its window was closed: only a free panel.
  const popOutArtifact = usePopout<Artifact>("artifact", (a, asked) => { if (asked || !sideRef.current) setArtifact(a); });
  const popOutBrowser = usePopout<BrowserView>("browser", (b, asked) => { if (asked || !sideRef.current) setSide({ browser: b }); });
  const popOutTerminal = usePopout<TerminalView>("terminal", (t, asked) => { if (asked || !sideRef.current) setSide({ terminal: t }); });
  const artifactDrag = useRef<{ startX: number; startW: number } | null>(null);
  const onArtifactResizeDown = (e: React.PointerEvent) => { e.preventDefault(); try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* */ } artifactDrag.current = { startX: e.clientX, startW: artifactW }; };
  const onArtifactResizeMove = (e: React.PointerEvent) => { if (!artifactDrag.current) return; const dx = artifactDrag.current.startX - e.clientX; setArtifactW(Math.max(360, Math.min(window.innerWidth - 320, artifactDrag.current.startW + dx))); }; // drag left = wider right panel
  const onArtifactResizeUp = () => { if (artifactDrag.current) { artifactDrag.current = null; try { localStorage.setItem("ct-artifact-w", String(Math.round(artifactW))); } catch { /* */ } } };

  const loadConvRef = useRef<(id: string) => Promise<void>>(async () => {}); // for hooks wired before loadConv is defined
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const newChatRef = useRef<(() => void) | null>(null); // lets earlier callbacks reset to a blank chat
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const cwdRef = useRef<string>("");
  const forceBottom = useRef(false); // scroll to the end after opening a conversation
  const trail = useTrail(); // follows new content until the user scrolls up
  const [atBottom, setAtBottom] = useState(true); // drives the "jump to latest" button while streaming
  const syncJump = useCallback((el: HTMLElement) => setAtBottom(trail.following || fromBottom(el) <= 8), [trail]);
  // Rendered-history window. A long conversation holds thousands of blocks; mounting them all is what
  // made opening and typing slow. Render the tail, then grow the window as the user scrolls up —
  // straight from the items already in memory, so it is instant (no fetch) while staying cheap.
  const [visible, setVisible] = useState(VIS_FIRST);
  // While the user is scrolled up, blocks appended to the thread widen the window instead of sliding it, so
  // what they are reading (or the very top) is not unmounted.
  const [seen, setSeen] = useState<{ id: string | null; len: number }>({ id: null, len: 0 });
  if (seen.id !== activeId || seen.len !== items.length) {
    if (seen.id === activeId && !trail.following && items.length > seen.len) setVisible((v) => v + items.length - seen.len);
    setSeen({ id: activeId, len: items.length });
  }
  const growAnchor = useRef<{ height: number; top: number } | null>(null); // scroll anchor across a grow
  const highlightRef = useRef<string>(""); // when set, scroll to + flash the first message containing it
  const activeIdRef = useRef<string | null>(null); // latest activeId for stable callbacks (voice)
  const modelRef = useRef<string>(""); // latest model for stable callbacks (voice)
  const voiceSinks = useRef<Set<(e: AppEvent) => void>>(new Set()); // voice-mode event subscribers
  useEffect(() => { activeIdRef.current = activeId; }, [activeId]);
  useEffect(() => { modelRef.current = defaultModel; }, [defaultModel]); // what a NEW chat starts on

  const nextOffsetRef = useRef(0);
  const loadingMoreRef = useRef(false);
  // Merge conversation pages, keeping the first row seen per session id (favorites, prepended on
  // page 0, win over a later recency-page duplicate).
  const dedupeConvs = (list: Conv[]) => { const seen = new Set<string>(); const out: Conv[] = []; for (const c of list) { if (seen.has(c.sessionId)) continue; seen.add(c.sessionId); out.push(c); } return out; };
  // Background cache warming: after the list loads, quietly fetch + cache the top conversations that
  // aren't cached yet, one at a time and gently, so switching to any of them is instant (paints from
  // cache) instead of showing a loader. Skips the active chat, backs off during a live turn.
  const prewarmedRef = useRef(false);
  const prewarmCache = useCallback((list: Conv[]) => {
    if (typeof navigator !== "undefined" && !navigator.onLine) return;
    const targets = list.filter((c) => !c.pending && !c.sessionId.startsWith("pending-")).slice(0, 12);
    void (async () => {
      for (const c of targets) {
        if (c.sessionId === activeIdRef.current) continue;
        if (busyRef.current) return; // don't compete with a live turn for bandwidth
        try {
          // Was: skip anything already cached. That froze the cache at first-write, so the most-used
          // conversations paint instantly with STALE content and you wait for the full refetch to see
          // what actually happened. Now a cached conversation is topped up by delta, which is cheap
          // enough to do for all of them on every pass.
          await idle();
          const cached = await offline.getConv(c.sessionId).catch(() => null);
          const d = await api.conversation(c.sessionId, cached?.cur, true);
          const events: AppEvent[] = d.events || [];
          if (d.delta === true && cached) {
            if (!events.length) continue; // already current
            const merged = await foldInSlices(events, cached.items as Item[], applyEvent);
            if (c.sessionId === activeIdRef.current) continue; // opened meanwhile: its store writes the cache
            await idle();
            // applyEvent can grow the LAST existing bubble (a text_delta), so rewrite from there.
            await offline.saveConvItems(c.sessionId, merged, Math.max(0, cached.items.length - 1), { busy: !!d.busy, cwd: d.cwd, live: !!d.live, cur: d.partial ? "" : d.cur });
          } else {
            const built = await foldInSlices(events, [] as Item[], applyEvent);
            if (c.sessionId === activeIdRef.current) continue;
            await idle();
            await offline.saveConvItems(c.sessionId, built, 0, { busy: !!d.busy, cwd: d.cwd, live: !!d.live, cur: d.partial ? "" : d.cur });
          }
        } catch { /* skip this one */ }
        await new Promise((r) => setTimeout(r, 500)); // gentle on a weak link
      }
    })();
  }, []);
  const autoPagesRef = useRef(0); // pages fetched on their own since page 0 was read or the drawer opened
  const convListRef = useRef<HTMLDivElement>(null);
  const refreshConvs = useCallback(() => {
    api.convs(0)
      .then((d) => {
        autoPagesRef.current = 0;
        const list: Conv[] = d.conversations || [];
        const favs: Conv[] = d.favorites || [];
        const merged = dedupeConvs([...favs, ...list]).sort((a, b) => b.mtime - a.mtime); // most-recent first
        setConvs((had) => kept(had, merged)); offline.cacheList(merged);
        nextOffsetRef.current = typeof d.nextOffset === "number" ? d.nextOffset : list.length;
        setHasMore(!!d.hasMore);
        if (!prewarmedRef.current && merged.length) { prewarmedRef.current = true; setTimeout(() => prewarmCache(merged), 1500); }
      })
      .catch(async () => { const cached = await offline.getCachedList<Conv[]>(); if (cached) setConvs(cached); }); // offline: serve the last cached list
  }, [prewarmCache]);
  const loadMoreConvs = useCallback(() => {
    if (loadingMoreRef.current || !hasMore) return;
    loadingMoreRef.current = true;
    api.convs(nextOffsetRef.current)
      .then((d) => {
        const more: Conv[] = d.conversations || [];
        loadingMoreRef.current = false; // before the list changes: the fill effect looks at it
        setConvs((prev) => dedupeConvs([...prev, ...more]).sort((a, b) => b.mtime - a.mtime));
        nextOffsetRef.current = typeof d.nextOffset === "number" ? d.nextOffset : nextOffsetRef.current;
        setHasMore(!!d.hasMore);
      })
      .catch(() => {})
      .finally(() => { loadingMoreRef.current = false; });
  }, [hasMore]);
  // Pull the server read markers and merge by max into the local map, so a chat read on another
  // device shows read here too. Local wins only where it is NEWER (a read this device made offline).
  const syncReads = useCallback(() => {
    api.reads().then((d) => {
      const srv: Record<string, number> = d.reads || {};
      const local = lastReadRef.current;
      let localAhead: Record<string, number> | null = null, news = false;
      for (const [id, t] of Object.entries(srv)) if ((t as number) > (local[id] || 0)) { local[id] = t as number; news = true; }
      for (const [id, t] of Object.entries(local)) if (t > (srv[id] || 0)) (localAhead ??= {})[id] = t;
      saveLastRead(local); if (news) setReadTick((x) => x + 1);
      if (localAhead) void api.pushReads(localAhead).catch(() => {}); // push markers the server hasn't got
    }).catch(() => { /* offline: local map holds */ });
  }, []);
  const refreshFavs = useCallback(() => {
    api.favorites().then((d) => {
      const srv = new Set<string>((d.favorites || []).map((x: any) => String(x)));
      const pend = loadFavPending();
      const ids = Object.keys(pend);
      // apply not-yet-synced offline toggles on top of the server truth, then push them
      for (const id of ids) { if (pend[id]) srv.add(id); else srv.delete(id); }
      setFavorites(srv); saveFavsLocal(srv);
      for (const id of ids) api.toggleFav(id, pend[id]).then(() => { const p = loadFavPending(); delete p[id]; saveFavPending(p); }).catch(() => { /* still offline */ });
    }).catch(() => { setFavorites(loadFavsLocal()); }); // offline: keep the cached set
  }, []);
  const refreshContext = useCallback((id: string | null) => {
    if (!id || id.startsWith("pending-")) { setContext(null); return; }
    const show = (next: { percentage: number; total: number; max: number; estimated?: boolean } | null) => setContext((had) => kept(had, next));
    // The stream reports context on every assistant message (and replay on every result), so a
    // conversation that has said anything has an exact figure already. No round trip, no jumping
    // between an estimate and the truth.
    const s = manager.get(id);
    if (s?.ctx) {
      if (s.ctx.max) ctxMaxSet(id, s.ctx.max);
      const max = s.ctx.max || ctxMaxGet(id);
      activeCtxMax = max;
      show({ percentage: Math.min(100, (s.ctx.used / max) * 100), total: s.ctx.used, max, estimated: false });
      return;
    }
    api.context(id).then((d) => {
      if (d?.available) { ctxMaxSet(id, d.max); activeCtxMax = d.max; show({ percentage: d.percentage, total: d.total, max: d.max, estimated: false }); return; }
      const max = ctxMaxGet(id); // THIS conversation's window (from when it was last live), not a global
      activeCtxMax = max;
      // Not live in memory: use the REAL context from the last committed turn's usage (stamped on
      // assistant items during replay), so a reopened conversation shows its true last-message context.
      let realCtx = 0;
      for (let k = itemsRef.current.length - 1; k >= 0; k--) { const t = itemsRef.current[k]; if (t.kind === "assistant" && t.usage) { realCtx = t.usage.context; break; } }
      if (realCtx > 0) { show({ percentage: Math.min(100, (realCtx / max) * 100), total: realCtx, max, estimated: false }); return; }
      const est = estimateContextTokens(itemsRef.current); // last resort (no usage recorded yet)
      show(est > 0 ? { percentage: Math.min(100, (est / max) * 100), total: est, max, estimated: true } : null);
    }).catch(() => { /* keep the last value on a transient error */ });
  }, []);
  const doCompact = useCallback(async () => {
    const s = activeStoreRef.current;
    if (!s || s.compacting) return;
    trail.resume(); forceBottom.current = true; // pin to the bottom so the banner (then the card) is in view
    s.beginCompact(); // optimistic banner; the backend "compacting"/"compact" events keep it honest
    try {
      const r = await api.compact(s.id);
      if (r?.error) { console.error("[compact]", r.error); s.endCompactFallback(); setModelError(r.error === "no live conversation to compact" ? "Compact: chat not running" : r.error); return; }
    } catch (e) { console.error("[compact]", e); setModelError("Compact: server not reached"); }
    // Safety net: if the compact events never arrive (e.g. dropped stream), clear the banner anyway.
    // A real compaction of a full context takes minutes, not seconds (measured: 122s on a 477k-token
    // conversation). At 45s this fired MID-compaction: the banner vanished, the ring refreshed against
    // pre-compaction numbers.
    setTimeout(() => { s.endCompactFallback(); refreshContext(s.id); }, 300000);
  }, [refreshContext]);
  // Which conversations have an offline message queued (resume target) — drives the queued indicator
  // on EXISTING conversations, not just brand-new offline chats.
  const refreshQueue = useCallback(async () => {
    const q = await offline.getQueue();
    setQueued(q.length);
    const ids = new Set<string>(q.flatMap((it) => (it.body?.resume ? [String(it.body.resume)] : [])));
    setQueuedIds((had) => kept(had, ids));
  }, []);
  // Mark a conversation read. Store the conversation's OWN mtime (the NAS file clock, same source the
  // unread check compares against) — NOT Date.now(), whose phone clock can lag the NAS and leave the
  // dot stuck "unread" forever. max() so a stale local mtime never lowers the marker.
  // `list` lets a caller pass the CURRENT convs. Without it this read convsRef, which is synced by
  // an effect declared BELOW the read-marking effect — so on a convs update markRead ran first and
  // always saw the PREVIOUS list. After a turn finished, refreshConvs brought the new mtime, this
  // marked read against the old one, and the conversation you were sat in looked unread the moment
  // you navigated away, clearing only when you came back.
  const [readPusher] = useState(() => createReadPusher((reads) => api.pushReads(reads)));
  const markRead = useCallback((id: string | null, list?: Conv[]) => {
    if (!id || id.startsWith("pending-")) return;
    const conv = (list ?? convsRef.current).find((c) => c.sessionId === id);
    const mark = conv ? Math.max(conv.mtime, lastReadRef.current[id] || 0) : (lastReadRef.current[id] || Date.now());
    lastReadRef.current[id] = mark; saveLastRead(lastReadRef.current); setReadTick((t) => t + 1);
    readPusher.push(id, mark);
    // Tell the service worker what is now read so it can dismiss any tray notification whose
    // conversations have all been read. A "conversation finished" notification otherwise sat there
    // until tapped, even though you had already opened and read it.
    const src = list ?? convsRef.current;
    const readIds = src.filter((c) => (lastReadRef.current[c.sessionId] || 0) >= c.mtime).map((c) => c.sessionId);
    if (readIds.length) void notifySwRead(readIds);
  }, []);
  const toggleFav = useCallback((id: string) => {
    setFavorites((s) => {
      const fav = !s.has(id);
      const n = new Set(s); if (fav) n.add(id); else n.delete(id);
      saveFavsLocal(n); // durable immediately, so a reload/offline keeps it
      const pend = loadFavPending(); pend[id] = fav; saveFavPending(pend); // remember intent until the server acks
      api.toggleFav(id, fav).then((d) => {
        if (d?.favorites) { const srv = new Set<string>((d.favorites as any[]).map(String)); setFavorites(srv); saveFavsLocal(srv); }
        const p = loadFavPending(); if (p[id] === fav) { delete p[id]; saveFavPending(p); } // acked
      }).catch(() => { /* offline: stays in pending, replayed by refreshFavs on reconnect */ });
      return n;
    });
  }, []);

  // The model list and the app settings that ride with it. Loaded once at start; a failed or empty
  // answer (a slow first probe of the CLI past the timeout, a restart in progress) used to leave the
  // model menu empty until the app was reloaded, so it retries, and opening an empty menu asks again.
  const modelsTry = useRef(0);
  const [modelErrors, setModelErrors] = useState<ModelError[]>([]); // providers with no models, and why
  const loadModelsRef = useRef<() => void>(() => {});
  loadModelsRef.current = () => {
    api.models().then((d) => {
      if (!d.models?.length) throw new Error("no models");
      setModelErrors(d.modelErrors || []);
      // a provider's models arrive after its CLI answers: ask again, a few times
      if (d.modelsPending && modelsTry.current < 6) { modelsTry.current++; setTimeout(() => loadModelsRef.current(), 3000); }
      else modelsTry.current = 0;
      { // Menu: aliases only (latest of each family). Pinned "claude-*" versions go to the Other dialog.
        const all: Model[] = d.models || [];
        const quick = all.filter((m) => !m.id.startsWith("claude-"));
        const pinned = all.filter((m) => m.id.startsWith("claude-"));
        const seen = new Set(pinned.flatMap((m) => [baseModelId(m.id), m.label]));
        setModels(quick.length ? quick : all);
        setMoreModels(quick.length ? [...pinned, ...(d.moreModels || []).filter((m: Model) => !seen.has(baseModelId(m.id)) && !seen.has(m.label))] : d.moreModels || []); } setDefaultCwd(d.defaultCwd || ""); cwdRef.current = d.defaultCwd || ""; setVoiceAvail(!!d.voice); setVoices(d.voices || []); if (!localStorage.getItem("ct-voice-name") && d.defaultVoice) setTtsVoiceState(d.defaultVoice); { const def = d.defaultModel || d.models?.[0]?.id; if (!newChatPick() && def) setDefaultModel(def); }
    }).catch(() => { if (++modelsTry.current <= 6) setTimeout(() => loadModelsRef.current(), 5000); });
  };
  useEffect(() => {
    // Paint the last cached conversation list INSTANTLY (before any network), so a cold open on a slow
    // or flaky link shows your chats immediately instead of an empty sidebar until the network answers.
    // refreshConvs() then reconciles it. Only fills if we don't already have rows (network won a race).
    void offline.getCachedList<Conv[]>().then((cached) => { if (cached?.length) setConvs((prev) => (prev.length ? prev : cached)); }).catch(() => {});
    loadModelsRef.current();
    refreshConvs();
    refreshFavs();
    syncReads();
    const c = new URLSearchParams(location.search).get("c");
    if (c) void loadConv(c);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Context-window gauge: refresh for the open conversation on open, when a turn ends (busy flips),
  // and on a slow poll while it's live.
  useEffect(() => { refreshContext(activeId); const t = setInterval(() => refreshContext(activeId), 15000); return () => clearInterval(t); }, [activeId, busy, refreshContext]);
  // Owner's rolling 5h usage + the claude.ai plan session limit for the composer footer (slow poll).
  // The plan figure is null on the first response (the server fetches it in the background), so a quick
  // second pull picks it up without waiting a whole interval.
  useEffect(() => {
    const pull = () => api.usage().then((d) => {
      const five = d?.available ? { output5h: d.output5h, url: d.url } : null;
      setUsage5h((had) => kept(had, five));
      const s = d?.subscription?.available ? d.subscription : null;
      setSubscription((had) => kept(had, s));
      // Warn the person currently using the app when the SHARED 5h session limit is high and the
      // box is contended. activeUsers is null on a guest sidecar (no DB) -> treat as contended so
      // guests still see it. Shows once per episode; re-arms when the condition clears.
      const warnPct = typeof d?.warnPct === "number" ? d.warnPct : 70;
      const n: number | null = typeof d?.activeUsers === "number" ? d.activeUsers : null;
      const contended = n == null ? true : n >= 2;
      const u = s?.fiveHour?.utilization;
      if (typeof u === "number" && u >= warnPct && contended) {
        if (!limitDismissed.current) {
          const toast = { left: Math.max(0, 100 - Math.round(u)), resetIn: fmtResetIn(s!.fiveHour!.resetsAt), n: n ?? 0 };
          setLimitToast((had) => kept(had, toast));
        }
      } else {
        limitDismissed.current = false;
        setLimitToast(null);
      }
    }).catch(() => {});
    pull(); const t = setInterval(pull, 60000); const t2 = setTimeout(pull, 5000);
    return () => { clearInterval(t); clearTimeout(t2); };
  }, []);
  // Live conversation statuses (thinking / waiting) for the list indicators + queued-message set.
  useEffect(() => {
    const pull = () => {
      if (navigator.onLine) api.statuses()
        .then((d) => {
          setStatuses((had) => kept(had, d?.statuses || {})); netMiss.current = 0; setReachable(true); // a real response = link works
          // A conversation live on the server that this client's sidebar has never seen is a new chat
          // started on another device. Pull the list ONCE so it appears without a manual refresh.
          const known = new Set(convsRef.current.map((c) => c.sessionId));
          let fresh = false;
          for (const id of Object.keys(d?.statuses || {})) {
            if (!/^[A-Za-z0-9-]{20,}$/.test(id) || known.has(id) || seenConvIds.current.has(id)) continue;
            seenConvIds.current.add(id); fresh = true;
          }
          // A turn finishing (busy -> idle) changes that chat's place in the list, on whichever device ran it.
          const prev = prevStatusesRef.current;
          for (const [id, st] of Object.entries<any>(d?.statuses || {})) if (prev[id]?.busy && !st?.busy) fresh = true;
          prevStatusesRef.current = d?.statuses || {};
          if (fresh) refreshConvs();
        })
        .catch(() => { netMiss.current += 1; if (netMiss.current >= 2) setReachable(false); });        // TWO misses in a row before crying unstable: one dropped 4s poll is not a down link, and flipping the banner on every single miss made a fine connection look flaky
      void refreshQueue();
      if (navigator.onLine) void pullNotices();
    };
    pull(); const t = setInterval(pull, 4000); return () => clearInterval(t);
  }, [refreshQueue, refreshConvs]);
  // Self-heal the open question. The thread can miss an ask_user card (seen on a phone: its live
  // stream stalled mid-turn, it resumed from a transcript copy, and the question that arrived in the
  // gap never showed), or hold a stale one that the composer then "answers". The status poll knows
  // the truth about waiting; whenever it, or the set of questions open on screen, changes, fetch the
  // server's pending asks once and merge them. One fetch per change, at most every 8 s.
  const askSyncKey = useRef("");
  const askSyncAt = useRef(0);
  const askWaiting = !!(activeId && statuses[activeId]?.waiting);
  const [askRetry, setAskRetry] = useState(0);
  const askOpen = items.flatMap((it) => (it.kind === "ask" && it.answered === undefined ? [it.askId] : it.kind === "widget" && !it.result ? [it.widgetId] : [])).join(",");
  useEffect(() => {
    const s = activeStoreRef.current, id = activeIdRef.current;
    if (!s || !id || id.startsWith("new-")) return;
    // A poll that says the same renders nothing, so a try put off or failed comes back by its own timer.
    let again: ReturnType<typeof setTimeout> | undefined;
    const retry = (ms: number) => { clearTimeout(again); again = setTimeout(() => setAskRetry((n) => n + 1), ms); };
    const stop = () => clearTimeout(again);
    const openIds = (st: ConvStore) => st.items.flatMap((it) => (it.kind === "ask" && it.answered === undefined ? [it.askId] : it.kind === "widget" && !it.result ? [it.widgetId] : [])).sort();
    const open = openIds(s);
    const waiting = !!statuses[id]?.waiting;
    const key = `${id}|${waiting ? 1 : 0}|${open.join(",")}`;
    if (key === askSyncKey.current) return;
    if (!waiting && !open.length) { askSyncKey.current = key; return; } // nothing open anywhere: agreed
    const wait = 8000 - (Date.now() - askSyncAt.current);
    if (wait > 0) { retry(wait + 50); return stop; }
    askSyncAt.current = Date.now();
    let gone = false;
    void api.conversation(id, s.cur, true).then((d: any) => {
      if (activeStoreRef.current !== s) return;
      s.mergeAsks(d?.live && Array.isArray(d.pendingAsks) ? d.pendingAsks : []);
      s.mergeWidgets(d?.live && Array.isArray(d.pendingWidgets) ? d.pendingWidgets : []);
      const after = openIds(s);
      askSyncKey.current = `${id}|${waiting ? 1 : 0}|${after.join(",")}`;
    }).catch((e) => { console.error("[asks] open questions not loaded:", e); if (!gone) retry(8050); });
    return () => { gone = true; stop(); };
  }, [statuses, activeId, askWaiting, askOpen, askRetry]);
  // App-icon badge: how many agents are WAITING on you. Deliberately not "how many are busy" — the
  // badge answers "does anything need me", and a working agent does not. The service worker sets the
  // same badge from a status push while the app is closed, so the two agree.
  const hiddenUnseen = useHiddenUnseen(); // notices that came while the page is hidden
  useEffect(() => {
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    if (typeof nav.setAppBadge !== "function") return;
    const waiting = Math.max(Object.values(statuses).filter((v) => v?.waiting).length, hiddenUnseen);
    try { void (waiting > 0 ? nav.setAppBadge(waiting) : nav.clearAppBadge?.()); } catch { /* unsupported */ }
  }, [statuses, hiddenUnseen]);

  // Tell the server this device can take the coalesced status pushes. Only Android updates a same-tag
  // notification silently; on iOS the 15s cadence would alert every cycle, so it stays off there. Re-sent
  // on every boot so a subscription made before this flag existed gets upgraded in place.
  useEffect(() => {
    if (!("serviceWorker" in navigator) || typeof Notification === "undefined") return;
    if (Notification.permission !== "granted") return;
    void navigator.serviceWorker.ready.then(async (reg) => {
      const sub = await reg.pushManager.getSubscription();
      if (!sub) return;
      const body = { ...(sub.toJSON() as Record<string, unknown>), cadence: /Android/i.test(navigator.userAgent), ua: navigator.userAgent };
      await fetch("/_ct/subscribe", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    }).catch(() => { /* not subscribed / offline */ });
  }, []);

  // Re-establish the delta cursor after a turn we watched live. Streaming leaves evDirty set, which
  // stops the service worker topping this conversation up while the app is closed — and "I watched it
  // start, then closed the app" is the exact case the background cache exists for. Costs one tiny
  // meta call, not a transcript. Settles first so the SDK has finished flushing the turn to the jsonl;
  // adopting a count mid-write could leave a duplicate bubble on the next fold.
  useEffect(() => {
    if (busy || !activeId) return;
    const s = activeStoreRef.current;
    if (!s || !s.evDirty || !s.hydrated || s.id.startsWith("pending-") || s.id.startsWith("new-")) return;
    let cancelled = false;
    const t = setTimeout(() => {
      void api.convMeta(s.id).then((d: { cur?: string; busy?: boolean }) => {
        // Bail on anything that changed under us: a new turn started, the user switched away, or the
        // store picked up more live events while the request was in flight.
        if (cancelled || activeStoreRef.current !== s || s.busy || d.busy) return;
        if (!d.cur) return;
        s.cur = d.cur;
        s.evDirty = false;
        s.flushCache(); // persist the recovered cursor so the SW can use it while we are closed
      }).catch(() => { /* offline: stays dirty and self-heals with a full fetch on next open */ });
    }, 3000);
    return () => { cancelled = true; clearTimeout(t); };
  }, [busy, activeId]);

  // Reflect the real subscription state each time Settings opens: permission can be revoked in browser
  // settings, or the subscription dropped by the browser, with the app none the wiser.
  useEffect(() => {
    if (!settingsOpen) return;
    if (!pushSupported()) { setPushOn(false); return; }
    void getPushSub().then((sub) => setPushOn(Notification.permission === "granted" && !!sub));
  }, [settingsOpen]);

  const togglePush = useCallback(async () => {
    setPushBusy(true); setPushErr(null);
    try {
      if (pushOn) { await disablePush(); setPushOn(false); }
      else {
        const r = await enablePush();
        setPushOn(r.ok);
        if (!r.ok) setPushErr(r.error || "Could not enable");
      }
    } finally { setPushBusy(false); }
  }, [pushOn]);

  // Mark the open conversation read on open and whenever its turn finishes (busy flips off).
  // Re-mark on convs updates too: after a turn finishes, refreshConvs bumps the active conversation's
  // mtime a beat later — without this, switching away right then would show it falsely unread.
  useEffect(() => { if (activeId && !busy && (!mapOpen || mapPanel)) markRead(activeId, convs); }, [activeId, busy, convs, markRead, mapOpen, mapPanel]); // under the map it is not read, unless the panel shows it
  useEffect(() => { itemsRef.current = items; }, [items]); // for the context estimate
  // Persist the composer draft under the current conversation as it changes (so a switch or reload keeps
  // it). activeIdRef holds the live conversation id; a new chat saves under the "__new__" key.
  useEffect(() => { saveDraft(draftId(), input); }, [input]);
  // Text typed in a window's row on the map is this box's too, when it is the same chat.
  useEffect(() => onDraft((key, text, by) => { if (by === "map" && key === "ct-draft:" + (draftId() || "__new__")) setInput(text); }), []);
  useEffect(() => { setAttached(draftId(), attachments.length); }, [attachments, activeId]);
  // Switching conversation / starting a new chat swaps the composer text programmatically (loadDraft),
  // which doesn't fire the onInput auto-resize. Recompute the textarea height so it fits the new draft
  // and shrinks back down from a tall unsent message left in the previous chat.
  useEffect(() => {
    const ta = taRef.current; if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 220) + "px";
  }, [activeId, mapPanel, panelOn]);
  const convsRef = useRef<Conv[]>([]);
  useEffect(() => { convsRef.current = convs; }, [convs]); // latest list for read-marking / lookups
  const busyRef = useRef(false);
  useEffect(() => { busyRef.current = busy; }, [busy]);
  // Each store caches itself (tail-diff, ≤1/s) as its items change — no app-level cache writer. We
  // only force a flush the instant the page is hidden (phone lock / app switch), before JS freezes.
  useEffect(() => {
    const flush = () => { if (document.visibilityState === "hidden") activeStoreRef.current?.flushCache(); };
    const flushNow = () => activeStoreRef.current?.flushCache();
    document.addEventListener("visibilitychange", flush);
    window.addEventListener("pagehide", flushNow);
    return () => { document.removeEventListener("visibilitychange", flush); window.removeEventListener("pagehide", flushNow); };
  }, []);

  // PWA auto-update: the page always runs the current build. The baseline is the build this page
  // actually runs (the hash in its own main-<hash>.js tag), not the first poll: the service worker
  // serves a cached shell first, so a page can start on an old build while the server is already
  // on a new one. A first poll as baseline hid exactly that case (2026-11-22: a Firefox tab ran the
  // 11-11 build for hours and its turns lost the human mark). Any mismatch reloads at once, unless
  // there is an unsent draft; then the toast shows and the next check reloads once the box is empty.
  useEffect(() => {
    const own = document.querySelector<HTMLScriptElement>('script[src*="/app/assets/main-"]')?.src.match(/main-([A-Za-z0-9]+)\.js/)?.[1] ?? null;
    let baseline: string | null = own;
    let stop = false;
    const check = async () => {
      try {
        const v = (await (await fetch("/app/api/version", { cache: "no-store" })).text()).trim();
        if (!v || v === "dev") return;
        if (baseline === null) { baseline = v; return; }
        if (v !== baseline) {
          console.info("[update] build", baseline, "->", v);
          // An unsent draft, a running upload or a held message delays the reload (uploads.ts blocksReload).
          if (!blocksReload(taRef.current?.value || "", uploads)) { void hardRefresh(); return; }
          // Cache the NEW build's shell + assets now, so the reload after the draft is sent is offline-safe.
          try { navigator.serviceWorker?.ready.then((reg) => (reg.active || navigator.serviceWorker.controller)?.postMessage({ type: "ct-precache" })).catch(() => {}); } catch { /* */ }
          setUpdateAvail(true);
        }
      } catch { /* offline / transient — ignore */ }
    };
    check();
    const iv = setInterval(() => { if (!stop) check(); }, 60_000);
    const onVis = () => { if (document.visibilityState === "visible") void check(); }; // check the moment it's reopened
    document.addEventListener("visibilitychange", onVis);
    return () => { stop = true; clearInterval(iv); document.removeEventListener("visibilitychange", onVis); };
  }, []);

  // Register the shared service worker from the app too — the terminal overlay is the only
  // other place that does, so an /app-only PWA install needs this for offline load + Background
  // Sync. Same script + scope as the terminal, so it's idempotent (no double registration).
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/_ct/sw.js", { scope: "/" }).catch(() => {});
    // Ask the SW to (re)cache THIS build's shell + assets now that we've loaded, so a later cold
    // offline launch always opens. The SW also precaches on activate, but an already-active worker
    // won't re-run activate for a new build — this ping covers that.
    navigator.serviceWorker.ready.then((reg) => { (reg.active || navigator.serviceWorker.controller)?.postMessage({ type: "ct-precache" }); }).catch(() => {});
  }, []);

  // Record that the app is the surface to reopen on next PWA launch (see the overlay's launch
  // routing). Deliberately "/app" with no ?c= so a relaunch lands on the default view, not a
  // specific conversation.
  // Root serves the app as of 2026-08-31, so the app makes the reopen-last-surface call the terminal
  // overlay used to make. Only a genuine cold PWA launch honours it: an in-app hop carries a referrer
  // and a manual reload reports type "reload", so neither bounces you away mid-use.
  useEffect(() => {
    try {
      const sp = new URLSearchParams(location.search);
      const standalone = isStandalone();
      const navType = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type || "";
      const cold = sp.get("home") === "1" || (standalone && !document.referrer && navType !== "reload");
      if (cold && localStorage.getItem("ct-last-surface") === "/terminal") { location.replace("/terminal"); return; }
      if (sp.get("home") === "1") history.replaceState(history.state, "", location.pathname);
      localStorage.setItem("ct-last-surface", "/app");
    } catch { /* */ }
  }, []);

  // Force the freshest assets. We do NOT unregister the service worker (it's the shared
  // push worker for the whole PWA); clearing Cache Storage + reloading the no-store shell
  // is what actually pulls the new hashed bundle.
  const hardRefresh = async () => {
    try { const keys = await caches.keys(); await Promise.all(keys.map((k) => caches.delete(k))); } catch {}
    location.reload();
  };

  // Edge-swipe to open the sidebar (right from the left edge) and swipe-left to close it. Only
  // horizontal gestures act; vertical scrolls and stationary long-presses are ignored.
  const swipe = useRef<{ x: number; y: number; fromLeft: boolean; done: boolean } | null>(null);
  const onAppTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0]; if (!t) return;
    // Start in the left ~45% of the screen counts as an "open" candidate. (Not the very edge only —
    // iOS reserves the extreme edge for its own back-swipe, so that never reaches us.)
    swipe.current = { x: t.clientX, y: t.clientY, fromLeft: t.clientX < window.innerWidth * 0.45, done: false };
  };
  const onAppTouchMove = (e: React.TouchEvent) => {
    const s = swipe.current, t = e.touches[0]; if (!s || s.done || !t) return;
    const dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (Math.abs(dx) < 12) return; // wait for a clear horizontal intent
    if (Math.abs(dx) <= Math.abs(dy) * 1.2) { s.done = true; return; } // it's a vertical scroll, bail
    if (!drawer && s.fromLeft && dx > 45) { setDrawer(true); s.done = true; }
    else if (drawer && dx < -45) { setDrawer(false); s.done = true; }
  };
  const onAppTouchEnd = () => { swipe.current = null; };

  const listIn = useRef<string | null>(null); // which container and chat the message list is in
  // Before the effects below, which read the thread's height.
  useLayoutEffect(() => { if (unsized.size) { sizeChunks(unsized); unsized.clear(); } });

  const landAsk = useRef(0); // until when the panel may still scroll to its open question
  const [boxFocused, setBoxFocused] = useState(false);
  const typingNow = writing(boxFocused, input);
  const heldAsk = useRef<string | null>(null);
  const [askTap, setAskTap] = useState(0); // a question that came while the box was written in
  // autoscroll: jump to the end when a conversation is opened, else follow while the trail is on.
  // useLayoutEffect (pre-paint) so a cache->network reconcile re-pins to the bottom BEFORE the browser
  // paints — otherwise the reconcile paints near the top and this yanks it down a second time (the
  // visible "scrolls from the top again" jump when opening a cached conversation).
  useLayoutEffect(() => {
    const el = scrollRef.current; if (!el) return;
    const at = panelOn ? mapPanel : null, list = at ? ("chat" in at ? "panel:" + at.chat : "circle" in at ? "circle:" + at.circle : null) : chatShown ? "page" : null; // a subagent has a list of its own
    if (listIn.current !== list) { listIn.current = list; if (list) forceBottom.current = true; landAsk.current = at && "chat" in at ? Date.now() + ASK_LAND_MS : 0; } // the list moved into or out of the panel
    // Written in: the view is left where it is, whatever arrives (a switch of chat still goes to its end).
    const open = items[openAskAt(items)], ask = open?.kind === "ask" ? open.askId : open?.kind === "widget" ? open.widgetId : null;
    if (typingNow && ask && !(ask in typedOver.current) && draftStartRef.current < (askSeenRef.current[ask] ?? Date.now())) typedOver.current[ask] = null; // it came while the box was written in
    if (typingNow && !forceBottom.current) { if (ask && !heldAsk.current) heldAsk.current = ask; return; }
    if (heldAsk.current) { if (ask) landAsk.current = Date.now() + ASK_LAND_MS; heldAsk.current = null; } // sent or cleared
    // The composer opens on the question its chat waits on. The card may come after the list does (the
    // network, after the cache), be drawn again by it, and stand above the mounted tail: it is gone to until
    // the reader does something, or the time is up.
    if (landAsk.current > Date.now() && !highlightRef.current) {
      const at = openAskAt(items);
      if (at >= 0 && items.length - at >= visible) { setVisible(items.length - at + 2); return; }
      if (at >= 0 && el.querySelector("[data-open-ask]")) {
        forceBottom.current = false; trail.stop(); setAtBottom(false);
        const go = () => {
          const card = el.querySelector<HTMLElement>("[data-open-ask]");
          if (card && landAsk.current) el.scrollTop = askScroll(el.scrollTop, card.getBoundingClientRect(), el.getBoundingClientRect());
        };
        go(); requestAnimationFrame(go); setTimeout(go, 300); // what is above is measured as it comes into view
        return;
      }
    }
    if (forceBottom.current) { forceBottom.current = false; trail.resume(); setAtBottom(true); trail.pin(el, items.length); requestAnimationFrame(() => trail.pin(el, items.length)); return; }
    // The first upward input turns the trail off (app/trail.ts) and this stops moving the view.
    trail.pin(el, items.length);
    syncJump(el);
  }, [items, busy, compacting, visible, heldHere, loadSince, mapPanel, panelOn, chatShown, typingNow, askTap]);
  // whatever the reader does in the list or the box ends the going to the question
  useEffect(() => {
    const stop = (e: Event) => { if ((e.target as Element).closest?.(".scroll, textarea")) landAsk.current = 0; };
    const kinds = ["wheel", "touchstart", "pointerdown", "keydown"];
    for (const kind of kinds) document.addEventListener(kind, stop, { capture: true, passive: true });
    return () => { for (const kind of kinds) document.removeEventListener(kind, stop, { capture: true }); };
  }, []);

  // Every scroll: update the trail and the jump-to-latest button.
  const onThreadScroll = useCallback(() => {
    const el = scrollRef.current; if (!el) return;
    trail.scrolled(el);
    syncJump(el);
    // Approaching the top of the mounted window: pull in the previous chunk. The data is already
    // here, so this only mounts more blocks. Record the scroll geometry first — the new blocks are
    // prepended, and without re-anchoring below the viewport would jump backwards.
    if (el.scrollTop < el.clientHeight * GROW_AHEAD) {
      setVisible((v) => {
        if (v >= (activeStoreRef.current?.items.length ?? 0)) return v;
        if (!growAnchor.current) growAnchor.current = { height: el.scrollHeight, top: el.scrollTop };
        return v + VIS_STEP;
      });
    }
  }, []);
  // Scroll to a subagent's card and flash it. Mirrors the search-hit jump: a card can sit above the
  // mounted window, so mount the rest and retry on the next frame rather than silently doing nothing.
  const jumpToAgent = useCallback((id: string) => {
    const find = () => scrollRef.current?.querySelector(`[data-agent-id="${id}"]`) as HTMLElement | null;
    const go = (el: HTMLElement) => {
      trail.stop();
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      el.classList.add("hl-flash");
      setTimeout(() => el.classList.remove("hl-flash"), 2200);
    };
    const el = find();
    if (el) { go(el); return; }
    setVisible(items.length);                       // card is above the mounted tail -> mount it all
    requestAnimationFrame(() => { const e2 = find(); if (e2) go(e2); });
  }, [items.length]);

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current; if (!el) return;
    trail.resume(); setAtBottom(true); trail.pin(el, activeStoreRef.current?.items.length ?? 0);
  }, []);

  // Home: mount the whole history, then go to its real top.
  const jumpToTop = useCallback(() => {
    const el = scrollRef.current; if (!el) return;
    trail.up(el);
    growAnchor.current = null;
    flushSync(() => setVisible((v) => Math.max(v, activeStoreRef.current?.items.length ?? 0)));
    el.scrollTop = 0;
  }, []);

  // The picture viewer steps through the whole chat: mount the rest, keeping the view where it is.
  useEffect(() => registerMountAll(() => {
    const el = scrollRef.current, all = activeStoreRef.current?.items.length ?? 0; if (!el) return;
    flushSync(() => setVisible((v) => {
      if (v >= all) return v;
      growAnchor.current = { height: el.scrollHeight, top: el.scrollTop };
      return all;
    }));
  }), []);

  // Keep the reading position fixed across a window grow: the blocks mounted above added height, so
  // shift scrollTop by exactly that much. Runs before paint, so the user never sees the jump.
  useLayoutEffect(() => {
    const el = scrollRef.current; if (!el) return;
    const a = growAnchor.current;
    if (a) {
      growAnchor.current = null;
      const delta = el.scrollHeight - a.height;
      if (delta > 0) { el.scrollTop = a.top + delta; return; }
      // The step stayed inside a chunk that is mounted already. At the very top no scroll event comes to
      // ask again, so take the next step here.
      if (visible < items.length) { growAnchor.current = a; setVisible((v) => v + VIS_STEP); }
      return;
    }
    // The window can be shorter than the viewport (short blocks), and then no scroll event can ever
    // fire to grow it — the user would be stranded with no way to reach the earlier history. Top it
    // up until it overflows. Bounded: each pass adds a step and stops at the full list.
    if (visible < items.length && el.scrollHeight <= el.clientHeight) setVisible((v) => v + VIS_STEP);
  }, [visible, items]);

  // A new width (a turned phone, a side panel) makes the measured heights wrong: measure again.
  useEffect(() => {
    const el = scrollRef.current; if (!el) return;
    let width = el.clientWidth;
    const watch = new ResizeObserver(() => { if (el.clientWidth === width) return; width = el.clientWidth; sizeChunks(el.querySelectorAll<HTMLElement>(".chunk")); });
    watch.observe(el);
    return () => watch.disconnect();
  }, [panelOn]);

  // A different conversation starts from the tail again (and drops the old one's mounted blocks).
  useEffect(() => { setVisible(VIS_FIRST); growAnchor.current = null; }, [activeId]);

  // App-level hooks the stores call: URL + list refresh when a new chat gets its real id, sidebar
  // reorder when a turn finishes, the voice tap + stall clock on every ACTIVE-store event, and the
  // context-gauge refresh. Only the active store drives the view side effects.
  useEffect(() => {
    manager.hooks = {
      onInit: (store, sid) => {
        if (store === activeStoreRef.current) { activeIdRef.current = sid; nav.swap(sid); } // an edit forks to a new id
        setTimeout(refreshConvs, 400);
      },
      onList: refreshConvs,
      onResult: () => setTimeout(refreshConvs, 500),
      onEvent: (store, e) => {
        if (store !== activeStoreRef.current) return;
        for (const fn of voiceSinks.current) { try { fn(e); } catch {} } // feed voice mode
      },
      onContext: (store) => { if (store === activeStoreRef.current) refreshContext(store.id); },
      // Our cursor belongs to a log this runner never had (it restarted): the store's live tail is
      // history the server cannot replay. Reload the open one from the transcript; a background one is
      // emptied so the pool re-seeds it the same way.
      onResync: (store) => {
        store.disconnect();
        if (store === activeStoreRef.current) { void loadConvRef.current(store.id); return; }
        store.items = []; store.hydrated = false; store.evDirty = true;
      },
    };
    return () => { manager.hooks = null; };
  }, [refreshConvs, refreshContext]);

  const [netTick, setNetTick] = useState(0); // bumped on connection change to re-evaluate the budget
  // How many conversations to stream in the BACKGROUND, from connection quality alone (stable, so the
  // pool doesn't churn): 0 on save-data / 2g; 1 on 3g / slow links; up to 2 on good 4g.
  const bgBudget = useCallback((): number => {
    void netTick;
    const c: any = (navigator as any).connection;
    if (c) {
      if (c.saveData) return 0;
      const et = c.effectiveType;
      if (et === "slow-2g" || et === "2g") return 0;
      if (et === "3g") return 1;
      if (typeof c.downlink === "number" && c.downlink > 0 && c.downlink < 1) return 1;
      if (typeof c.rtt === "number" && c.rtt > 600) return 1;
      return 2;
    }
    return 1; // no Network Information API (e.g. iOS Safari) -> conservative
  }, [netTick]);

  // Background pool: the manager keeps busy, non-active conversations streaming into cache (capped by
  // bandwidth). One owned socket per conversation, so this only opens missing streams / closes
  // unwanted ones — no churn. Re-runs on the 5s status poll, switch, connectivity, or bandwidth change.
  useEffect(() => {
    if (!online) { for (const s of manager.stores.values()) if (s.id !== activeId) s.disconnect(); return; }
    manager.reconcileBackground(statuses, activeId, bgBudget());
  }, [statuses, activeId, online, netTick, bgBudget]);
  useEffect(() => {
    const c: any = (navigator as any).connection;
    if (!c?.addEventListener) return;
    const onChange = () => setNetTick((n) => n + 1);
    c.addEventListener("change", onChange);
    return () => c.removeEventListener("change", onChange);
  }, []);
  useEffect(() => () => manager.closeAll(), []); // close every socket on unmount

  // Open a conversation: point the view at its store, paint instantly from what we already have (memory
  // -> cache), then reconcile from the network once and connect if it's live. The store holds its items
  // continuously, so a switch is a pointer change — no reconnect, no re-fetch when it's already in memory.
  // `resync`: a same-conversation catch-up (coming back to the app). Fetch what this device missed
  // and reconnect, without the side effects of OPENING a chat (drawer, search, read-aloud, spinner).
  const loadConv = useCallback(async (id: string, highlight?: string, opts?: { resync?: boolean; panel?: boolean; retry?: boolean }) => { // panel: into the composer over the map, no move
    const resync = !!(opts?.resync || opts?.retry) && activeIdRef.current === id;
    const shown = !resync || !!opts?.retry; // the view says it is on its way: an open, or Retry
    // The history is asked for first: nothing may be awaited before it. The copy on this device is read beside it.
    const s = manager.ensure(id);
    // Every user bubble must carry its transcript id (edit and delete act on it). Bubbles from the
    // offline cache or a live stream have none, so a store holding any of those loads in full.
    const tail = () => (s.cur && !s.evDirty && !s.items.some((x) => x.kind === "user" && !x.midTurn && !x.copied && !x.uuid) ? s.cur : undefined);
    const read = (since?: string) => retryTimeout(() => api.conversation(id, since), () => activeStoreRef.current === s);
    let asked = s.hydrated ? tail() : s.items.length ? undefined : offline.cursorHint(id);
    const early = navigator.onLine ? read(asked) : null;
    early?.catch(() => {}); // awaited below
    activeStoreRef.current?.flushCache(); // snapshot the conversation we're leaving so returning is instant
    // A stale edit target from another conversation must not carry over, nor its attachment chips. A
    // resync is the SAME conversation catching up (app refocused): an edit in progress stays. Clearing
    // it here is what turned an edit into a plain new message on 2026-10-26.
    if (!resync) {
      setEditing(null); setEditError(null);
      if (editChipsRef.current) { editChipsRef.current = false; clearChips(); }
    }
    const switching = activeIdRef.current !== id; // a real switch (not a same-conv reconnect/reload)
    if (switching && !opts?.panel) { setChatShown(true); setMapPanel(null); } // from wherever a chat is opened, the chat shows
    if (switching) { swapChips(draftId(), id); newCircle.current = null; }
    setActiveStore(s); activeStoreRef.current = s;
    activeIdRef.current = id;
    if (switching) restoreDraft(id); // swap the composer to this conversation's saved draft
    if (!resync) {
      setSearch(""); setSearchHits([]); setSearchTitles([]); // opening a result clears the search so the full list is back
      stopReadAloud(); setReading(null); // don't keep reading a message from the conversation you just left
      setDrawer(false);
      if (switching && !opts?.panel) nav.open(id, mapView.current);
    }
    // Jump to the end only when actually OPENING a different conversation. A same-conversation reload
    // (stall-watchdog resync, stream reconnect, offline-queue drain) must not force-scroll, or it yanks
    // you back to the bottom every few seconds while you're scrolled up reading.
    if (highlight) highlightRef.current = highlight; else if (switching) { highlightRef.current = ""; forceBottom.current = true; }
    if (shown) s.loadStart(); // before the cache is read: that takes seconds on a busy machine
    // Instant paint: if the store isn't already hydrated in memory, fill it from the offline cache.
    let whole = false; // the server's answer is all that is needed: what is parked is in it
    const copy = (async () => {
      if (!s.hydrated && !s.items.length) {
        const cached = await offline.getConv(id).catch(() => null);
        if (cached && !whole && activeStoreRef.current === s && !s.hydrated && !s.items.length) s.hydrate(cached.items, { busy: cached.busy, cwd: cached.cwd, cur: cached.cur }, true);
      }
      // Fold anything the service worker pulled in while the app was closed. This is the payoff of the
      // background cache: the turns that landed while you were away are already on disk, so they paint
      // with no network at all.
      if (activeStoreRef.current !== s || !s.hydrated || whole) return; // without the items they follow, the parked events are only a tail: the full load has them
      const parked = await offline.takePendingEvents(id).catch(() => null);
      if (parked && !whole && activeStoreRef.current === s) {
        s.applyDelta(parked.events as AppEvent[], parked.cur);
        s.flushCache();                          // persist the folded result before dropping the parked copy
        void offline.clearPendingEvents(id);
      }
    })().catch((e) => console.error("[load] cached copy", id, e));
    if (!early) { // offline
      await copy;
      if (!s.items.length) s.showItems([{ kind: "assistant", text: "_This conversation isn't cached for offline viewing._" }]);
      if (shown) s.loadEnd();
      return;
    }
    try {
      let d = await early;
      s.loadFailed = "";
      if (activeStoreRef.current !== s) return; // user switched away while we fetched
      // A tail needs the rows it follows. The copy gets half a second: a database busy writing can take many seconds,
      // and the whole history is then the faster way.
      if (d.delta === true && tail() !== asked) {
        await Promise.race([copy, new Promise((done) => setTimeout(done, 500))]);
        // Live events or another answer reached this store while the tail was on its way: folding it now would show them twice.
        if (tail() !== asked) {
          whole = true;
          asked = tail();
          d = await read(asked);
          if (d.delta === true && (s.evDirty || s.cur !== asked)) d = await read();
          if (activeStoreRef.current !== s) return;
        }
      }
      whole = true;
      void offline.clearPendingEvents(id);
      s.adoptModel(d);
      // Delta path: the server only sent what we were missing, so fold it instead of rebuilding. Skips
      // reconcile entirely, which is safe because appending can't discard local state the way a full
      // replace can. `delta:false` (no cursor, or a cursor the server couldn't honour) falls through to
      // the original full-replace path below, so a diverged cache always self-heals.
      if (d.delta === true) {
        s.applyDelta((d.events || []) as AppEvent[], d.cur, { busy: !!d.busy, cwd: d.cwd || defaultCwd, partial: !!d.partial, epoch: d.epoch, seq: d.seq });
        if (d.live && (d.pendingAsks?.length || d.pendingWidgets?.length)) s.openPending(d.pendingAsks || [], d.pendingWidgets || []);
        if (d.live) s.connect(true);
        return;
      }
      const serverItems: Item[] = (d.events || []).reduce((acc: Item[], e: AppEvent) => applyEvent(acc, e), [] as Item[]);
      // A live conversation blocked on an ask_user: the transcript's ask id can't unblock the tool, so
      // swap any unanswered asks for the server's real pending asks.
      if (d.live && Array.isArray(d.pendingAsks) && d.pendingAsks.length) {
        for (let i = serverItems.length - 1; i >= 0; i--) if (serverItems[i].kind === "ask" && (serverItems[i] as any).answered === undefined) serverItems.splice(i, 1);
        for (const a of d.pendingAsks) serverItems.push({ kind: "ask", askId: a.askId, question: a.question, options: a.options || [], multiSelect: a.multiSelect, allowText: a.allowText, code: a.code, approval: a.approval });
      }
      // Same for open plug-in widgets: the live widget id is the one that unblocks the tool.
      if (d.live && Array.isArray(d.pendingWidgets) && d.pendingWidgets.length) {
        for (let i = serverItems.length - 1; i >= 0; i--) { const w = serverItems[i]; if (w.kind === "widget" && !w.result) serverItems.splice(i, 1); }
        for (const w of d.pendingWidgets) serverItems.push({ kind: "widget", widgetId: w.widgetId, plugin: w.plugin, widget: w.widget, props: w.props || {}, ...(w.title ? { title: w.title } : {}) });
      }
      s.reconcile(serverItems, { busy: !!d.busy, cwd: d.cwd || defaultCwd, cur: d.cur, epoch: d.epoch, seq: d.seq, partial: !!d.partial });
      // reconcile keeps the page's own items when they are ahead: the open questions go in either way
      if (d.live && (d.pendingAsks?.length || d.pendingWidgets?.length)) s.openPending(d.pendingAsks || [], d.pendingWidgets || []);
      if (d.live) s.connect(true); // stream follow-up events; connect() is a no-op if already connected
    } catch (e) {
      console.error("[load] conversation", id, e);
      // a catch-up over rows that are shown is the connection line's matter: a "failed" there would outlast it
      if (!navigator.onLine) await copy;
      if (navigator.onLine) { if (shown || !s.items.length) s.loadFailed = (e as Error)?.message || String(e); }
      else if (!s.items.length) s.showItems([{ kind: "assistant", text: "_This conversation isn't cached for offline viewing._" }]);
    } finally { if (shown) s.loadEnd(); else s.signal(); }
  }, [defaultCwd]);

  // Coming back to the app (phone unlocked, tab refocused) after using another device: the list
  // and the open thread were only refreshed by this device's own actions, and a stream that died
  // while asleep reconnected only if this device thought a turn was running, so turns sent from the
  // other device stayed missing until the app was closed and reopened. Re-pull both on return, and
  // pull the list once a minute while visible so renames, deletes and reordering show up too.
  useEffect(() => {
    let last = 0;
    // Focus coming back from one of our own iframes (the artifact preview) is not a return to the
    // app. Reloading the thread on it replaced the cards between mousedown and click, so a second
    // artifact would not open and the card hover flickered. A window focus counts only after a blur
    // that really left the page: document.hasFocus() stays true while focus is inside our iframe.
    // (Firefox fires no window blur at all when focus enters the iframe, only the focus on the way
    // back, so the old "was the iframe active at blur" check never armed there.)
    let away = false;
    const onBlur = () => { setTimeout(() => { away = !document.hasFocus(); }, 0); };
    const resync = (ev?: Event) => {
      if (ev?.type === "focus" && !away) return;
      away = false;
      if (document.visibilityState !== "visible" || !navigator.onLine) return;
      const now = Date.now();
      if (now - last < 3000) return; // visibilitychange and focus fire together
      last = now;
      refreshConvs();
      syncReads(); // chats read on another device while this one slept (a resumed PWA never reloads)
      const id = activeIdRef.current;
      if (id && !id.startsWith("new-") && !id.startsWith("pending-")) void loadConv(id, undefined, { resync: true });
    };
    document.addEventListener("visibilitychange", resync);
    window.addEventListener("focus", resync);
    window.addEventListener("blur", onBlur);
    const iv = setInterval(() => { if (document.visibilityState === "visible" && navigator.onLine) { refreshConvs(); syncReads(); } }, 60_000);
    return () => { document.removeEventListener("visibilitychange", resync); window.removeEventListener("focus", resync); window.removeEventListener("blur", onBlur); clearInterval(iv); };
  }, [refreshConvs, loadConv, syncReads]);

  loadConvRef.current = loadConv;
  // Another chat opened from inside the chat view opens in the same container: the panel stays a panel.
  const openHere = useCallback((id: string) => {
    if (!panelOnRef.current) { void loadConv(id); return; }
    const go = () => composeRef.current({ chat: id });
    // a sheet just closed drops its history entry first; writing the panel's entry before that would be undone
    if ((history.state as { svSheet?: number } | null)?.svSheet) window.addEventListener("popstate", () => setTimeout(go, 0), { once: true });
    else go();
  }, [loadConv]);
  useEffect(() => { setOpenConversation(openHere); return () => setOpenConversation(null); }, [openHere]);
  const newChat = () => { swapChips(draftId(), null); newCircle.current = null; setMapPanel(null); setChatShown(true); setActiveStore(null); activeStoreRef.current = null; activeIdRef.current = null; clearChips(); setEditing(null); setEditError(null); setInput(loadDraft(null)); cwdRef.current = defaultCwd; nav.open("", mapView.current); setDrawer(false); taRef.current?.focus(); };
  newChatRef.current = newChat;
  // View a queued (offline) new chat immediately — show its message + a note, without waiting for it
  // to drain into a real conversation. A pending- store never caches or connects.
  const viewPending = useCallback((c: Conv) => {
    const s = manager.ensure(c.sessionId);
    setActiveStore(s); activeStoreRef.current = s; activeIdRef.current = c.sessionId;
    s.showItems([{ kind: "user", text: c.queuedText || c.title }, { kind: "notice", noticeKind: "info", text: "Queued — this sends and starts the conversation as soon as you're back online." }]);
    setChatShown(true); setDrawer(false); nav.open("", mapView.current);
  }, []);

  // #region offline: online/offline detection + queued-message drain
  // A turn held offline shows the waiting-to-send clock. Sending it is only half the job: without
  // this the store stays on sendState "queued" and the clock never becomes ticks, so a message that
  // went through still reads as stranded. Hand the turn back to the normal delivery path instead.
  const settleQueued = (body: { text: string; resume?: string }, serverId: string) => {
    const s = (body.resume ? manager.get(body.resume) : null) || manager.findQueuedNewChat(body.text);
    if (!s) return;
    const oldId = s.id;                         // rebind mutates s.id, so read it first
    if (oldId !== serverId) {                   // a chat started offline only gets its id now
      manager.rebind(s, serverId);
      if (activeIdRef.current === oldId || activeStoreRef.current === s) activeIdRef.current = serverId;
    }
    s.setBusy(true);                            // the server has taken the turn, so a reply is coming
    s.setSendState("delivered");
    s.connect(false);                           // stream the reply in rather than waiting for a poll
  };

  const drainQueueUI = useCallback(async () => {
    const q = await offline.getQueue();
    if (!q.length) return;
    let lastId: string | null = null;
    for (const it of q.sort((a, b) => a.createdAt - b.createdAt)) {
      try {
        const r = await api.start(it.body);
        if (it.qid != null) await offline.removeQueued(it.qid);
        if (r?.id) { lastId = r.id; settleQueued(it.body, r.id); }
        else if (r?.error) ((it.body.resume ? manager.get(it.body.resume) : null) || manager.findQueuedNewChat(it.body.text))?.refused(r, it.body);
      } catch { break; } // dropped offline again — leave the rest queued
    }
    await refreshQueue();
    refreshConvs();
    // reconnect the active conversation's stream so a drained message's reply streams in live
    if (lastId && (lastId === activeIdRef.current || activeIdRef.current === null)) { const s = manager.ensure(lastId); setActiveStore(s); activeStoreRef.current = s; activeIdRef.current = lastId; s.connect(false); }
  }, [refreshConvs, refreshQueue]);

  const drainingRef = useRef(false);
  useEffect(() => {
    const goOnline = () => {
      setOnline(true);
      prewarmedRef.current = false; // re-warm the cache once we're back on a connection
      void (async () => {
        await drainQueueUI();
        refreshFavs(); // flush favourite toggles made while offline
        syncReads();    // reconcile read markers made on other devices while we were offline
        // Reload the open conversation: while offline it may have shown a partial/uncached view,
        // and a fresh server fetch pulls the full history now that we're back.
        const id = activeIdRef.current;
        if (id && !id.startsWith("pending-")) void loadConv(id);
      })();
    };
    const goOffline = () => setOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    void refreshQueue();
    if (navigator.onLine) void drainQueueUI(); // send anything left queued from a previous session
    // Keep trying to drain while ONLINE too: on a weak-but-connected link a send can fail and queue
    // without an offline->online transition ever firing, which used to strand the queue (and the
    // "sending N queued" banner) forever. Retry every 8s until it's empty.
    const t = setInterval(() => { if (navigator.onLine && !drainingRef.current) { drainingRef.current = true; void drainQueueUI().finally(() => { drainingRef.current = false; }); } }, 8000);
    return () => { window.removeEventListener("online", goOnline); window.removeEventListener("offline", goOffline); clearInterval(t); };
  }, [drainQueueUI, loadConv, refreshFavs, refreshQueue, syncReads]);
  // #endregion

  // Liveness. The server heartbeats every 15s as a data frame we can see; a socket quiet for HB_DEAD
  // is dead, whatever the browser says, and is reopened. The reopen resumes from `seq`, so nothing is
  // lost and nothing is reloaded. This replaces a watchdog that inferred death from silence, reloaded
  // the whole conversation, and reconnected with no cursor: a busy chat between two long tool calls
  // looked dead to it every 15s, and every message from another device sent in one of those gaps was
  // dropped on the floor.
  useEffect(() => {
    const t = setInterval(() => {
      if (!navigator.onLine) return;
      const now = Date.now();
      for (const st of manager.stores.values()) if (st.deadSocket(now)) { st.disconnect(); st.connect(); }
      const a = activeStoreRef.current;
      if (a && !a.connected && a.phase !== "idle" && a.epoch && !a.id.startsWith("new-") && !a.id.startsWith("pending-")) a.connect();
    }, 5000);
    return () => clearInterval(t);
  }, []);

  // #region search: debounced server search over all chats (the loaded ones are also filtered at once, below)
  useEffect(() => {
    const q = search.trim();
    setSearchError("");
    if (q.length < 2) { setSearchHits([]); setSearchTitles([]); setIndexBuild(null); setSearching(false); return; }
    setSearching(true);
    let cancelled = false;
    let t: ReturnType<typeof setTimeout>;
    const run = () => {
      api.search(q).then((d) => {
        if (cancelled) return;
        setSearchHits(d.results || []); setSearchTitles(d.titles || []); setSearching(false); setSearchError("");
        setIndexBuild(d.indexing ? d.progress ?? 0 : null);
        if (d.indexing) t = setTimeout(run, 5000); // more chats are found as the build goes on
      }).catch((e) => {
        console.error("[search]", e);
        if (cancelled) return;
        setSearchHits([]); setSearchTitles([]); setIndexBuild(null); setSearching(false);
        setSearchError((e as Error)?.message || String(e));
      });
    };
    t = setTimeout(run, 250);
    return () => { cancelled = true; clearTimeout(t); };
  }, [search]);
  // #endregion

  // Core send used by both the composer and voice mode. Renders the user turn optimistically,
  // starts/resumes the conversation, and returns its session id. Stable (reads refs) so the
  // voice bridge identity never churns.
  const submitText = useCallback(async (text: string, opts?: { voice?: boolean; store?: ConvStore }): Promise<string | null> => {
    if (!text.trim()) return null;
    text = transformPrompt(text); // plug-in prompt rewrites (composer.transformPrompt)
    // A held message names its own store: it sends into the chat it came from, not the one open now.
    const target = opts?.store;
    if (!target || target === activeStoreRef.current) { trail.resume(); setAtBottom(true); } // sending re-anchors to the bottom so you see your turn + the reply
    // Ensure there's a store to send into (a brand-new chat gets a temp store, promoted to its real id
    // when the server assigns one). addOptimisticUser renders the turn + flips busy immediately.
    let s = target ?? activeStoreRef.current;
    const isNewChat = target ? target.id.startsWith("new-") : (!s || s.id.startsWith("pending-"));
    if (isNewChat && !target) { s = manager.ensure("new-" + Date.now().toString(36) + Math.floor(performance.now())); setActiveStore(s); activeStoreRef.current = s; s.circle = newCircle.current; }
    // Stable client id so a redelivery (offline queue OR a timeout requeue) is deduped server-side
    // instead of posting the same turn twice, and so the server's echo of this turn matches it exactly.
    const cid = newId();
    s!.addOptimisticUser(text, cid); // renders the turn, flips busy, sets sendState "sending"
    if (s!.id.startsWith("new-")) s!.effort = effortRef.current; // shown until the chat's own effort event
    const body = { text, cid, resume: s!.id.startsWith("new-") ? undefined : s!.id, model: (s!.id.startsWith("new-") ? modelRef.current : s!.model) || undefined, effort: (s!.id.startsWith("new-") ? effortRef.current : s!.effort) || undefined, plan: s!.plan || undefined, cwd: (target && target !== activeStoreRef.current ? target.cwd : cwdRef.current) || undefined, voice: opts?.voice || undefined, circle: (s!.id.startsWith("new-") && s!.circle) || undefined };
    const queue = async () => {
      await offline.enqueueSend(body); offline.requestBackgroundSync(); offline.queueCount().then(setQueued);
      // A chat STARTED offline has no server id yet, so it wouldn't show anywhere. Drop a local
      // placeholder into the sidebar, flagged pending, so it's visible + clearly "waiting to send".
      if (isNewChat) {
        const firstLine = text.replace(/\s+/g, " ").trim().slice(0, 60) || "New chat";
        const pid = "pending-" + Date.now();
        setConvs((cs) => [{ sessionId: pid, title: firstLine, cwd: cwdRef.current || null, mtime: Date.now(), pending: true, queuedText: text }, ...cs]);
      }
      s!.setBusy(false); s!.setSendState("queued"); // visibly waiting to send, not lost
    };
    if (typeof navigator !== "undefined" && !navigator.onLine) { await queue(); return null; } // offline: hold it, send on reconnect
    try {
      // withTimeout so a hung request on a weak link fails fast into the queue instead of sitting
      // "sending" forever. A redelivery is deduped by cid, so the timeout can't double-send.
      if (s!.connected && !s!.id.startsWith("new-")) {
        const sent = await withTimeout(api.send({ id: s!.id, text, cid }));
        if (sent?.code === "ration") { s!.refused(sent, body); return null; }
        if (s!.sendState === "sending") s!.setSendState("delivered"); return s!.id;
      }
      const r = await withTimeout(api.start(body));
      if (r?.id) {
        // The chat exists from this answer on: its address and its sidebar row do not wait for the process to start.
        manager.rebind(s!, r.id);
        if (s === activeStoreRef.current) { activeIdRef.current = r.id; nav.swap(r.id); }
        refreshConvs();
        s!.connect(false); if (s!.sendState === "sending") s!.setSendState("delivered"); return r.id;
      }
      if (r?.code === "plan") openConnect(r.provider);
      if (r?.error) s!.refused(r, body); else s!.setBusy(false);
      return null;
    } catch { await queue(); return null; } // network died / timed out mid-send -> queue for reconnect
  }, []);

  const doSend = async () => {
    const raw = input.trim();
    // A failed chip blocks Send until it is removed: a message never goes out without its file.
    const live = attachments.map((id) => uploads.get(id)).filter((u): u is Upload => !!u);
    if (live.some((u) => u.status === "failed")) return;
    if (!raw && !live.length) return; // busy is allowed: the turn queues (processed after the current one)
    const stillUploading = live.some((u) => u.status === "uploading");
    if (editing && stillUploading) return; // an edit rewinds the chat: it waits for its files
    let text = raw;
    if (live.length) text = "Attached files:\n" + live.map((u) => u.path).join("\n") + (raw ? "\n\n" + raw : "");
    // Clear THIS conversation's saved draft now, keyed by the id we're sending FROM (null = new chat).
    // Doing it here (not only via the input-change effect) avoids a race where a new chat gets its real
    // id before the effect runs, leaving the "__new__" draft set so the next new chat reloads it.
    saveDraft(draftId(), "");
    const sentAttachments = attachments;
    const sentLive = live.map((u) => u.id);
    setInput(""); setAttachments([]);
    if (taRef.current) taRef.current.style.height = "auto";
    // The composer being emptied is authoritative. Without this, dictation's next poll returns the
    // same server-side transcript and splices the words you just sent back into the empty box, and
    // a tidy pass still running would paste them back a second later. Resetting keeps the mic open,
    // so you can send mid-thought and carry straight on into a clean composer.
    if (dictation.active) { dictation.reset(); dictAnchorRef.current = { prefix: "", suffix: "" }; }
    else dictAnchorRef.current = null;
    // Editing a past turn -> rewind-and-rerun instead of appending, with the chips as its attachments.
    if (editing) {
      const ed = editing;
      setEditing(null); setEditError(null);
      const err = await doEdit(ed, text);
      // Failed edits stay edits: restore the composer and the banner so it can be retried or cancelled.
      // Falling through to submitText() here is what used to append the edit as a duplicate turn.
      if (!err) uploads.removeAll(sentLive);
      if (err) { setEditing(ed); setEditError(err); setInput(raw); setAttachments(sentAttachments.filter((id) => !!uploads.get(id))); requestAnimationFrame(() => taRef.current?.focus()); }
      return;
    }
    // An unanswered ask_user card blocks the whole turn: the SDK is parked inside the tool call, so
    // a normal send only reaches the runner's input queue, which is not drained until the turn ends.
    // That reads as double grey ticks and no reply, forever. Typing an answer is the obvious thing
    // to do when the last thing on screen is a question, so route the text to the card instead.
    // Only when the draft was started AFTER the question appeared, though: text the user was already
    // typing when a question popped up is the mid-turn message they meant, not an answer. That goes
    // out as a normal (queued) message and the card stays open for them to answer.
    const askStore = activeStoreRef.current;
    const openAsk = live.length ? undefined : (askStore?.items.find((it) => it.kind === "ask" && it.answered === undefined && !it.approval) as Extract<Item, { kind: "ask" }> | undefined);
    const typedForAsk = !!openAsk && answersAsk(draftStartRef.current, askSeenRef.current[openAsk.askId] ?? 0, openAsk.askId in typedOver.current, typedOver.current[openAsk.askId] ?? null);
    if (askStore && openAsk && typedForAsk) {
      askStore.answerAsk(openAsk.askId, raw);
      void deliverAsk(askStore, openAsk.askId, raw);
      return;
    }
    // Files still uploading: the message waits in its chat and sends itself when they finish.
    if (stillUploading) {
      let s = activeStoreRef.current;
      if (!s || s.id.startsWith("pending-")) { s = manager.ensure("new-" + Date.now().toString(36) + Math.floor(performance.now())); setActiveStore(s); activeStoreRef.current = s; s.circle = newCircle.current; }
      trail.resume(); setAtBottom(true);
      const fresh = s.id.startsWith("new-");
      uploads.hold(s.id, raw, sentLive, { resume: fresh ? undefined : s.id, model: (fresh ? modelRef.current : s.model) || undefined, effort: (fresh ? effortRef.current : s.effort) || undefined, plan: s.plan || undefined, cwd: cwdRef.current || undefined, tz: clientTz(), circle: (fresh && s.circle) || undefined });
      return;
    }
    // Everything is uploaded: the chips hold their finished files only until the text is built.
    uploads.removeAll(sentLive);
    await submitText(text);
  };

  // #region dictation (composer mic)
  // Text lands where the caret was, so you can dictate into the middle of a half-typed message. The
  // anchor is captured once at the start: everything the transcript grows by is re-spliced between
  // the same prefix and suffix, which is what lets grey partial text be replaced in place.
  const dictAnchorRef = useRef<{ prefix: string; suffix: string } | null>(null);
  const onDictText = useCallback((text: string, done: boolean) => {
    const a = dictAnchorRef.current;
    if (!a) return;
    const sep = a.prefix && !/\s$/.test(a.prefix) ? " " : "";
    const caret = (a.prefix + sep + text).length;
    setInput(a.prefix + sep + text + a.suffix);
    if (done) dictAnchorRef.current = null;
    requestAnimationFrame(() => {
      const ta = taRef.current; if (!ta) return;
      ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 220) + "px";
      // Caret to the end of the dictated span, without focus() — on a phone that would throw the
      // keyboard up over the message you just spoke.
      if (done) { try { ta.setSelectionRange(caret, caret); } catch { /* */ } }
    });
  }, []);
  const dictation = useDictation({ onText: onDictText, tidy: dictTidy, enabled: voiceAvail });
  const toggleDictation = () => {
    if (dictation.active) { dictation.stop(); return; }
    const ta = taRef.current;
    const pos = ta && typeof ta.selectionStart === "number" ? ta.selectionStart : input.length;
    dictAnchorRef.current = { prefix: input.slice(0, pos), suffix: input.slice(pos) };
    dictation.start();
  };
  // #endregion

  // Stable bridge handed to voice mode: submit a turn + subscribe to the live event stream.
  const voiceBridge = useMemo<VoiceBridge>(() => ({
    submit: (text: string) => submitText(text, { voice: true }), // flag the turn so the backend adds the brief/TTS directive
    subscribe: (fn) => { voiceSinks.current.add(fn as (e: AppEvent) => void); return () => { voiceSinks.current.delete(fn as (e: AppEvent) => void); }; },
  }), [submitText]);

  const stop = async () => { const s = activeStoreRef.current; if (!s) return; s.setBusy(false); await api.interrupt(s.id); };

  // #region context menus (long-press / right-click): message copy+edit, conversation rename+delete
  const onMsgMenu = useCallback((x: number, y: number, text: string, kind: "user" | "assistant", i: number, extra?: { link?: string; code?: string }) => setMsgMenu({ x, y, text, kind, i, ...extra }), []);
  const onSubMenu = useCallback((x: number, y: number, text: string, kind: "user" | "assistant", i: number, extra?: { link?: string; code?: string }) => setMsgMenu({ x, y, text, kind, i, readOnly: true, ...extra }), []);
  // Clipboard API first; the hidden-textarea fallback covers browsers/contexts where it is missing.
  const copyText = (t: string) => {
    const fallback = () => { try { const ta = document.createElement("textarea"); ta.value = t; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0"; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove(); } catch { /* */ } };
    try { if (navigator.clipboard?.writeText) navigator.clipboard.writeText(t).catch(fallback); else fallback(); } catch { fallback(); }
  };
  // Enter edit mode for a past user turn: prefill the composer and remember which turn, so submit
  // rewinds-and-reruns from there (see doEdit) instead of appending a new turn.
  // Editing a turn loads its attachments into the composer chips too, so they can be removed or
  // added to before the rerun (doSend builds the same "Attached files:" text a normal send does).
  const startEdit = (i: number, t: string) => {
    const it = activeStoreRef.current?.items[i] as { kind: string; text?: string } | undefined;
    editChipsRef.current = true;
    if (it?.kind === "user" && it.text) {
      const p = parseUserText(it.text);
      const cid = activeIdRef.current;
      uploads.removeAll(attachmentsRef.current);
      setAttachments([...p.images, ...p.files].map((path) => uploads.addDone({ name: path.split("/").pop() || path, path, isImage: IMG_RE.test(path), preview: IMG_RE.test(path) ? downloadUrl(cid, path) : undefined })));
    }
    startEditText(i, t);
  };
  const startEditText = (i: number, t: string) => { const uuid = (activeStoreRef.current?.items[i] as { uuid?: string } | undefined)?.uuid; setMsgMenu(null); if (!uuid) { window.alert("Edit failed: message has no id"); return; } setEditing({ uuid, orig: t }); setEditError(null); setInput(t); requestAnimationFrame(() => { const ta = taRef.current; if (ta) { ta.focus(); ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 220) + "px"; ta.setSelectionRange(t.length, t.length); } }); };
  const cancelEdit = () => { setEditing(null); setEditError(null); setInput(""); clearChips(); if (taRef.current) taRef.current.style.height = "auto"; };
  // Rewind-and-rerun: drop the edited turn + everything after (optimistically), then ask the server to
  // roll files back to that turn's checkpoint, fork the transcript, and re-run the edited text. The
  // forked session's new id + reply stream back in on the existing socket. Returns null on success or
  // a human reason on failure. It must NEVER fall back to submitText(): an edit that degrades into a
  // plain send leaves the original turn in place and posts the edited text as a second, duplicate turn.
  const doEdit = async (ed: { uuid: string; orig: string }, text: string): Promise<string | null> => {
    const s = activeStoreRef.current;
    const realId = !!s && !s.id.startsWith("new-") && !s.id.startsWith("pending-");
    if (!s || !realId) return "This chat hasn't started on the server yet, so there's no turn to rewind. Cancel the edit to send it as a new message.";
    if (typeof navigator !== "undefined" && !navigator.onLine) return "You're offline. An edit rewinds the conversation on the server, so unlike a normal message it can't be queued. It will work once you're back online.";
    const target = ed.uuid; // the message's own id, same on client and server
    const at = s.items.findIndex((x) => (x as { uuid?: string }).uuid === target);
    if (at < 0) return "That message is no longer in this conversation.";
    trail.resume(); setAtBottom(true);
    const snapshot = s.items;
    s.truncateFrom(at);               // drop the edited bubble + everything after
    const cid = newId();              // the edited message's id, used by the server and Claude Code as-is
    s.addOptimisticUser(text, cid);   // re-render the edited text below; arms the echo dedup
    try {
      const r = await withTimeout(api.edit({ id: s.id, uuid: target, text, cid, model: s.model || undefined }), 30000);
      if (r?.error) { s.restore(snapshot); return "Couldn't edit that message: " + r.error; }
      if (s.sendState === "sending") s.setSendState("delivered");
      return null;
    } catch { s.restore(snapshot); return "Couldn't reach the server to edit, so nothing was sent and nothing was duplicated. Try again."; }
  };
  // The first real user turn is the whole conversation: it has Delete on the conversation instead.
  const isCopied = (i: number) => !!(activeStore?.items[i] as { copied?: boolean } | undefined)?.copied;
  const isFirstTurn = (items: Item[], i: number) => {
    for (let k = 0; k < i; k++) { const x = items[k]; if (x.kind === "user" && !x.midTurn && !x.copied) return false; }
    return true;
  };
  // Delete a sent message and everything after it: the server cuts the transcript back to just
  // before the message with this id (chat only; files are left alone).
  const deleteFrom = async (i: number) => {
    setMsgMenu(null);
    const s = activeStoreRef.current;
    if (!s || s.id.startsWith("new-") || s.id.startsWith("pending-") || !navigator.onLine) return;
    const target = (s.items[i] as { uuid?: string } | undefined)?.uuid;
    if (!target) { window.alert("Delete failed: message has no id"); return; }
    const snapshot = s.items;
    s.truncateFrom(i);
    try {
      const r = await api.deleteFrom({ id: s.id, uuid: target });
      if (r?.error) throw new Error(r.error);
    } catch (e) {
      s.showItems(snapshot);
      window.alert("Delete failed: " + (e instanceof Error ? e.message : String(e)));
      return;
    }
    s.evDirty = true; // the transcript was cut under the cursor: next load is a full one
    await loadConv(s.id, undefined, { resync: true });
    refreshConvs();
  };
  const deleteConv = useCallback(async (id: string) => {
    setConvMenu(null);
    setConvs((cs) => cs.filter((c) => c.sessionId !== id)); // optimistic
    void offline.deleteConvCache(id); // drop its cached messages too
    try { await api.del(id); } catch { refreshConvs(); return; }
    if (activeIdRef.current === id) newChatRef.current?.();
  }, [refreshConvs]);
  const renameConv = async (id: string, current: string) => {
    setConvMenu(null);
    const next = (typeof window !== "undefined" ? window.prompt("Rename conversation", current) : null);
    if (next == null) return;
    const t = next.trim();
    setConvs((cs) => cs.map((c) => (c.sessionId === id ? { ...c, title: t || c.title } : c)));
    try { const r = await api.setTitle(id, t); if (r?.error) { console.error("[title]", r.error); setModelError(r.error); } }
    catch (e) { console.error("[title]", e); setModelError("Rename failed: server not reached"); }
  };
  // #endregion

  // Deliver an ask answer to the server and make sure it actually lands. Two ways it used to vanish
  // without a trace: a dropped request on a weak link (the POST was fire-and-forget), and an askId
  // taken from a transcript-rendered card, which is the tool_use id and does not match the live
  // runner's key, so the server replied {ok:false} and nobody looked at it. Either way the card
  // showed answered while the turn stayed parked inside the tool call, waiting forever. So: retry,
  // re-target whatever ask is genuinely open, and if it still will not land, put the card back.
  const deliverAsk = useCallback(async (s: ConvStore, askId: string, answer: string) => {
    let id = askId;
    const post = async () => { try { const r = await api.answerAsk(s.id, id, answer); return r?.ok === true; } catch { return null; } }; // null = request failed, false = server refused
    for (let attempt = 0; attempt < 4; attempt++) {
      const ok = await post();
      if (ok === true) return;
      if (ok === false) {
        // The server has no open ask under that id. Either it is already answered (nothing to do) or
        // our id is stale, in which case answer the one the runner is really blocked on.
        try {
          const d = await api.conversation(s.id, s.cur, true);
          const open = (d.pendingAsks || [])[0];
          if (!open) return;
          if (open.askId !== id) { id = open.askId; continue; }
        } catch { /* fall through to the backoff */ }
      }
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
    s.unanswerAsk(askId);
  }, []);

  // User tapped an ask_user option: mark it chosen locally + tell the server (unblocks Claude).
  const answerAsk = useCallback((askId: string, answer: string) => {
    const s = activeStoreRef.current; if (!s) return;
    s.answerAsk(askId, answer);
    void deliverAsk(s, askId, answer);
  }, [deliverAsk]);

  // Tapping a PWA push (e.g. "Claude has a question") posts this from the service worker;
  // open that conversation so the ask card is right there to answer.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMsg = (ev: MessageEvent) => {
      const d: any = ev.data;
      if (d?.type === "ct-notification-click" && d.sessionId) { setChatShown(true); nav.open(String(d.sessionId), mapView.current); void loadConv(String(d.sessionId)); }
    };
    navigator.serviceWorker.addEventListener("message", onMsg);
    return () => navigator.serviceWorker.removeEventListener("message", onMsg);
  }, [loadConv]);

  // #region held sends owned by the service worker (uploads.ts, bgfetch.ts, sw.js)
  // The worker uploads the files and sends the message, with this page open or not. While the page is
  // open it only mirrors that: progress, then the sent turn, or the failure with Retry and Discard.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data as { type?: string; id?: string; convId?: string | null; text?: string; reason?: string; incomplete?: boolean } | null;
      if (!d || typeof d.type !== "string" || !d.type.startsWith("held-") || !d.id) return;
      if (d.type === "held-failed") { uploads.workerFailed(d.id, d.reason || "failed", !!d.incomplete); return; }
      const h = uploads.workerSent(d.id);
      if (d.type === "held-dropped") { console.error("[upload] held message dropped", d.id); if (h) setInput((cur) => (cur.trim() ? cur : h.raw)); return; }
      if (!h || !d.text) { refreshConvs(); return; }
      const s = manager.ensure(h.convKey);
      s.addOptimisticUser(d.text, h.id); // the server echo carries the same cid
      if (d.type === "held-queued") { s.setBusy(false); s.setSendState("queued"); void offline.queueCount().then(setQueued); void drainQueueUI(); return; }
      if (d.convId && s.id !== d.convId) {
        const old = s.id;
        manager.rebind(s, d.convId);
        if (activeStoreRef.current === s) { activeIdRef.current = d.convId; nav.swap(d.convId); }
        else if (activeIdRef.current === old) activeIdRef.current = d.convId;
      }
      refreshConvs();
      if (!s.connected) s.connect(false);
      if (s.sendState === "sending") s.setSendState("delivered");
    };
    navigator.serviceWorker.addEventListener("message", onMsg);
    return () => navigator.serviceWorker.removeEventListener("message", onMsg);
  }, [refreshConvs, drainQueueUI]);
  // A page opened after the app was closed: show the messages the worker still holds.
  useEffect(() => {
    void offline.getHeldRows().then((rows) => {
      if (!rows.length) return;
      uploads.restore(rows);
      const fresh = rows.find((r) => r.convKey.startsWith("new-"));
      if (fresh && !activeStoreRef.current && !new URLSearchParams(location.search).get("c")) { const s = manager.ensure(fresh.convKey); setActiveStore(s); activeStoreRef.current = s; setChatShown(true); }
    });
  }, []);
  // #endregion

  // The first unanswered ask — surfaced on top of voice mode (a tappable card can't be used
  // hands-free, but at least it's visible and answerable instead of hidden behind the overlay).
  const pendingAsk = useMemo(() => items.find((it) => it.kind === "ask" && it.answered === undefined) as Extract<Item, { kind: "ask" }> | undefined, [items]);
  // When each question first appeared, and when the current draft was started (first character after
  // an empty composer, from typing, paste or dictation). send() compares the two: see the ask routing.
  const askSeenRef = useRef<Record<string, number>>({});
  useEffect(() => { if (pendingAsk && askSeenRef.current[pendingAsk.askId] == null) askSeenRef.current[pendingAsk.askId] = Date.now(); }, [pendingAsk]);
  const draftStartRef = useRef(0);
  const typedOver = useRef<Record<string, number | null>>({}); // questions that came over typed text, and when each was tapped
  const tapAsk = () => { for (const id in typedOver.current) typedOver.current[id] = Date.now(); if (draftStartRef.current) draftStartRef.current = Date.now(); };
  // a draft brought back was begun before whatever question stands now
  const restoreDraft = (key: string | null) => { const text = loadDraft(key); draftStartRef.current = text.trim() ? 1 : 0; setInput(text); };
  useEffect(() => { if (!input.trim()) draftStartRef.current = 0; else if (!draftStartRef.current) draftStartRef.current = Date.now(); }, [input]);

  const closeChatSettings = useCallback(() => setChatSettings(false), []);
  const chatSettingsList = (): Setting[] => {
    const all = [...new Map([...models, ...(modelEntry ? [modelEntry] : [])].map((m) => [m.id, m])).values()];
    const list: Setting[] = [{
      label: "Model", value: modelEntry?.id ?? model,
      options: [...(modelEntry ? [] : [{ id: model, label: modelLabel }]), ...all.map((m) => ({ id: m.id, label: m.label })), ...(moreModels.length ? [{ id: "", label: "Other versions…" }] : [])],
      onPick: (id) => {
        const m = all.find((x) => x.id === id);
        if (!m) { setChatSettings(false); setOtherOpen(true); return; }
        const s = activeStoreRef.current;
        if (m.provider !== modelProvider && s && !s.id.startsWith("new-") && !s.id.startsWith("pending-")) setChatSettings(false); // the new chat dialog takes over
        void onPickModel(modelAt(m, effortNow?.id));
      },
    }];
    if (effortValue) list.push({ label: "Effort", value: effortValue, options: effortOptions, onPick: (id) => void onPickEffort(id) });
    if (planList.length > 1) list.push({ label: "Plan", value: activePlan, options: planList.map((p) => (needsSignIn(p, planFlow) ? { ...p, label: `${p.label} · ${"Sign-in needed"}` } : p)), onPick: (id) => void onPickPlan(id) });
    return list;
  };
  const [handoff, setHandoff] = useState<{ id: string; model: string; label: string; to: string; from: string; sending?: boolean } | null>(null);
  useEffect(() => {
    if (!handoff) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setHandoff(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [!!handoff]);
  const doHandoff = async () => {
    const h = handoff;
    if (!h || h.sending) return;
    setHandoff({ ...h, sending: true });
    try {
      const r = await api.handoff({ id: h.id, model: h.model });
      if (!r?.id) throw new Error(r?.error || "New chat failed");
      setHandoff(null);
      refreshConvs();
      if (panelOnRef.current) composeRef.current({ chat: r.id }); else await loadConvRef.current(r.id);
      const s = activeStoreRef.current;
      if (s && s.id === r.id) { s.model = h.model; s.signal(); }
    } catch (e) { console.error("[handoff]", e); setHandoff(null); setModelError((e as Error).message); }
  };
  const openConnect = (provider: string, plan?: string) => { setConnect(provider); setConnectPlan(plan); setChatSettings(false); setSettingsOpen(true); };
  useEffect(() => { if (!settingsOpen) { setConnect(undefined); setConnectPlan(undefined); } }, [settingsOpen]);
  // The setup dialog; pick: the model that was picked, chosen once the dialog is answered.
  const [setup, setSetup] = useState<{ row: SetupRow; pick?: string; sending?: boolean } | null>(null);
  const closeSetup = useCallback(() => setSetup(null), []);
  const answerSetup = async (answer: "skip" | "start", x = setup) => {
    if (!x || x.sending) return;
    setSetup({ ...x, sending: true });
    try {
      const r = await api.setupAnswer({ provider: x.row.id, answer });
      if (r?.code === "plan") { setSetup(null); openConnect(x.row.id); return; }
      if (r?.code === "ration" && r.bypass) setRationRetry({ line: r.error, provider: r.provider, model: r.model, run: () => void answerSetup(answer, x) });
      if (r?.error) throw new Error(r.error);
      flushSync(() => setSetup(null)); // the dialog leaves the history before the chat takes the address
      await backSettled();
      if (answer === "skip") { if (x.pick) applyPick(x.pick); return; }
      // the pick stands for new chats; the setup chat is what opens now
      if (x.pick) { setDefaultModel(x.pick); localStorage.setItem("ct-app-model", x.pick); }
      // Like a chat just sent: it has no transcript to load yet, so its stream is the way in.
      const s = manager.ensure(r.id);
      s.model = r.model; s.fromStart = true; s.setBusy(true); s.connect(false);
      activeStoreRef.current?.flushCache();
      setActiveStore(s); activeStoreRef.current = s; activeIdRef.current = r.id;
      setEditing(null); setEditError(null); clearChips(); restoreDraft(r.id); setDrawer(false);
      if (panelOnRef.current) { nav.panel({ chat: r.id }); setMapPanel({ chat: r.id }); } else nav.swap(r.id);
      trail.resume(); setAtBottom(true);
      refreshConvs();
    } catch (e) { console.error("[setup]", e); setSetup(null); setModelError((e as Error).message); }
  };
  const onPickModel = async (m: string) => {
    setMenuOpen(false); setOtherOpen(false); setModelError(null);
    const picked = [...models, ...moreModels].find((x) => runsModel(x, m))?.provider;
    const s = activeStoreRef.current, real = !!s && !s.id.startsWith("new-") && !s.id.startsWith("pending-");
    // Another family's first model, before any chat of it: the setup dialog holds the pick.
    if (picked && !(real && picked === modelProvider) && planInfo?.providers?.find((p) => p.id === picked)?.plans.length !== 0) {
      try {
        const row = (await api.setups(picked)).providers?.find((p) => p.id === picked);
        if (row?.needed) { setChatSettings(false); setSetup({ row, pick: m }); return; }
      } catch (e) { console.error("[setup]", e); } // unreachable: the pick is not held up
    }
    applyPick(m);
  };
  const applyPick = async (m: string) => {
    // A provider with no plan to run on here (a guest before connecting one): the connect steps.
    const picked = [...models, ...moreModels].find((x) => runsModel(x, m))?.provider;
    const unconnected = !!picked && planInfo?.providers?.find((p) => p.id === picked)?.plans.length === 0;
    if (unconnected) openConnect(picked);
    const s = activeStoreRef.current;
    if (s && !s.id.startsWith("new-") && !s.id.startsWith("pending-")) {
      const to = [...models, ...moreModels].find((x) => runsModel(x, m));
      // Another provider cannot continue this chat: offer a new one on its model, at its default effort.
      if (to && to.provider !== modelProvider) { if (!unconnected) setHandoff({ id: s.id, model: modelAt(to), label: to.label, to: to.providerLabel ?? "Claude", from: roleLabel ?? "Claude" }); return; }
      const before = s.model;
      s.model = m; s.signal(); // this conversation only; the server's model event confirms it for every device
      try {
        const r = await api.setModel({ id: s.id, model: m });
        // "not live" is no refusal: the next send resumes with s.model. Any other leaves the chat as it was, and says why
        if (r?.error && r.error !== "no live conversation") { console.error("[model] pick refused:", r.error); s.model = before; s.signal(); setModelError(r.error); }
      } catch (e) { console.error("[model]", e); /* offline: the next send resumes with s.model */ }
      return;
    }
    setDefaultModel(m); localStorage.setItem("ct-app-model", m); // new-chat page: the default for future chats
  };

  /** Picks an effort: a provider's level is another model id; Claude's is kept for the open chat, or for new ones. */
  const onPickEffort = async (id: string) => {
    setEffortMenuOpen(false);
    if (claudeEffort == null) { const e = modelEntry?.efforts?.find((x) => x.id === id); if (e && e.model !== model) await onPickModel(e.model); return; }
    if (id === claudeEffort) return;
    const s = activeStoreRef.current;
    if (s && !s.id.startsWith("new-") && !s.id.startsWith("pending-")) {
      const before = s.effort;
      s.effort = id; s.signal();
      try { const r = await api.setModel({ id: s.id, effort: id }); if (r?.error) { console.error("[effort] pick refused:", r.error); s.effort = before; s.signal(); setModelError(r.error); } }
      catch (e) { console.error("[effort]", e); /* offline: the next send resumes with s.effort */ }
      return;
    }
    setDefaultEffort(id); localStorage.setItem("ct-app-effort", id);
  };

  /** Picks a plan: for the open chat from its next message, and as the plan new chats start on. An error leaves both as they were. */
  const onPickPlan = async (id: string) => {
    setPlanMenuOpen(false);
    if (id === activePlan && !needsSignIn(planList.find((p) => p.id === id), planFlow)) return;
    const s = activeStoreRef.current, real = !!s && !s.id.startsWith("new-") && !s.id.startsWith("pending-");
    const plan = planList.find((p) => p.id === id);
    if (!plan) return;
    setModelError(null);
    await choosePlan(plan, planFlow, () => api.planPost("", { plan: id, ...(modelProvider ? { provider: modelProvider } : {}), ...(real ? { id: s!.id } : {}) }), {
      done: (d) => { setPlanInfo(d as unknown as PlanInfo); if (real) { s!.plan = id; s!.signal(); } },
      refused: setModelError,
      signIn: () => openConnect(modelProvider ?? "claude", id),
    });
  };

  const startRename = () => { if (!activeId) return; setTitleDraft(convs.find((c) => c.sessionId === activeId)?.title || ""); setEditingTitle(true); };
  const saveTitle = async () => {
    const t = titleDraft.trim();
    setEditingTitle(false);
    if (!activeId) return;
    if (t) setConvs((cs) => cs.map((c) => (c.sessionId === activeId ? { ...c, title: t } : c)));
    try { const r = await api.setTitle(activeId, t); if (r?.error) { console.error("[title]", r.error); setModelError(r.error); } }
    catch (e) { console.error("[title]", e); setModelError("Rename failed: server not reached"); }
    setTimeout(refreshConvs, 300);
  };

  // The chip appears at once and every file uploads in parallel (see uploads.ts).
  const addFiles = async (files: File[]) => {
    const ids = files.map((f) => uploads.start(f, activeIdRef.current, f.type.startsWith("image/") ? URL.createObjectURL(f) : undefined));
    setAttachments((a) => [...a, ...ids]);
  };
  // Drop every chip in the composer (aborting uploads still running).
  const clearChips = () => { uploads.removeAll(attachmentsRef.current); setAttachments([]); };
  // What plug-ins may drive (pluginhost.tsx Host): read through a ref so the bridge is set once.
  // After a bypass: the refused message again, same body and id, so it is not typed or posted twice.
  useEffect(() => {
    resendRefused = (it) => {
      const s = activeStoreRef.current;
      if (!s || !s.items.includes(it)) return;
      const { body } = it;
      setRationAsked((n) => n + 1);
      s.retrySend(it, body.text, body.cid);
      void (async () => {
        try {
          const real = !s.id.startsWith("new-") && !s.id.startsWith("pending-");
          if (s.connected && real) {
            const r = await withTimeout(api.send({ id: s.id, text: body.text, cid: body.cid }));
            if (r?.error) s.refused(r, body); else if (s.sendState === "sending") s.setSendState("delivered");
            return;
          }
          const r = await withTimeout(api.start(body));
          if (!r?.id) { s.refused(r ?? { error: "Not sent" }, body); return; }
          manager.rebind(s, r.id);
          if (s === activeStoreRef.current) { activeIdRef.current = r.id; nav.swap(r.id); }
          refreshConvs();
          s.connect(false); if (s.sendState === "sending") s.setSendState("delivered");
        } catch (e) { console.error("[ration] resend", e); s.refused({ error: "Not sent" }, body); }
      })();
    };
    return () => { resendRefused = null; };
  }, [refreshConvs]);
  const bridgeRef = useRef({ addFiles, submitText, setInput, items });
  bridgeRef.current = { addFiles, submitText, setInput, items };
  // A held message fires into the conversation it was sent from, whichever one is open now.
  useEffect(() => {
    fireHeld = (h, paths) => {
      const text = "Attached files:\n" + paths.join("\n") + (h.raw ? "\n\n" + h.raw : "");
      void bridgeRef.current.submitText(text, { store: manager.ensure(h.convKey) });
    };
    discardHandler = (id) => {
      const raw = uploads.discardHeld(id);
      if (raw) setInput((cur) => (cur.trim() ? cur : raw));
    };
    return () => { fireHeld = null; discardHandler = null; };
  }, []);
  useEffect(() => {
    setHostBridge({
      conversationId: () => activeIdRef.current,
      attach: (f) => bridgeRef.current.addFiles([f]),
      setComposer: (t) => { bridgeRef.current.setInput(t); taRef.current?.focus(); },
      send: async (t) => { await bridgeRef.current.submitText(t); },
      todos: () => latestTodos(bridgeRef.current.items),
    });
  }, []);
  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []); e.target.value = ""; if (!files.length) return;
    await addFiles(files);
  };
  // Paste a screenshot straight into the box. Non-image pastes fall through to the normal text paste.
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = pastedImages(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    void addFiles(files);
  };
  // Drag a file (or several) onto the composer to attach it.
  const [dragOver, setDragOver] = useState(false);
  const onDrop = (e: React.DragEvent) => {
    const files = Array.from(e.dataTransfer?.files || []);
    setDragOver(false);
    if (!files.length) return;
    e.preventDefault();
    void addFiles(files);
  };
  const onDragOver = (e: React.DragEvent) => {
    if (!Array.from(e.dataTransfer?.types || []).includes("Files")) return;
    e.preventDefault(); setDragOver(true);
  };

  // Desktop: Enter sends, Shift+Enter is a newline. Touch devices (phone/tablet): Enter is always a
  // newline — sending is the dedicated send button, so the on-screen keyboard's return key composes.
  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => { if (e.key === "Enter" && !e.shiftKey && !IS_TOUCH) { e.preventDefault(); void doSend(); } };
  const onInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => { setInput(e.target.value); const ta = e.target; ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 220) + "px"; };

  const showMap = useCallback(() => {
    if (!chatShownRef.current) { setMapFit((n) => n + 1); return; }
    setChatShown(false);
    nav.open(null);
  }, []);
  // A chat started on the map: the new-chat page's picks, in a circle. The cid stays with a text that failed,
  // so a retry of a send that did arrive is not a second chat. null: started; else why not.
  const mapSends = useRef(new Map<string, string>());
  const startInCircle = useCallback(async (text: string, circle: string, now: number): Promise<{ id: string } | { error: string }> => {
    if (!navigator.onLine) return { error: "offline" };
    const key = `${circle}\n${text}`, cid = mapSends.current.get(key) ?? newId();
    mapSends.current.set(key, cid);
    try {
      const r = await withTimeout(api.start({ text: transformPrompt(text), circle, cid, model: modelRef.current || undefined, effort: effortRef.current || undefined }));
      if (!r?.id) { if (r?.code === "plan") openConnect(r.provider); return { error: String(r?.error ?? "not sent") }; }
      mapSends.current.delete(key);
      markRead(r.id, [{ sessionId: r.id, title: "", cwd: null, mtime: now }]); // written here, so its result counts as unread
      refreshConvs();
      return { id: String(r.id) };
    } catch (e) { console.error("[chatmap] not started:", e); return { error: (e as Error).message || "not sent" }; }
  }, []);
  // A window on the map writes into its chat by the composer's own path (submitText), and stops it as Stop does.
  const mapSay = useMemo<SayApi>(() => ({
    send: async (chat, text) => {
      const s = manager.ensure(chat);
      await manager.fill(s);
      const id = await submitText(text, { store: s });
      markRead(chat, [{ sessionId: chat, title: "", cwd: null, mtime: Date.now() }]); // written here, so its result counts as unread
      return sendOutcome(id, s.sendState, s.items[s.items.length - 1]);
    },
    stop: async (chat) => { manager.get(chat)?.setBusy(false); await api.interrupt(chat); },
    ask: async (chat) => {
      const meta = await api.convMeta(chat), d = await api.conversation(chat, meta.cur || undefined, true);
      return d.pendingAsks?.[0]?.question ?? d.pendingWidgets?.[0]?.title ?? null;
    },
    compose: (chat, files) => composeRef.current({ chat }, files),
  }), [submitText]);
  // #region map composer: open, close, and what the entry of a Back or Forward says
  const showPanel = (p: PanelAt) => {
    parkedChips.current ??= new Map();
    setSide(null); setDrawer(false); setMenuOpen(false); setEffortMenuOpen(false); setPlanMenuOpen(false);
    setMapPanel(p);
    if ("chat" in p) {
      restoreDraft(p.chat);
      void loadConv(p.chat, undefined, { panel: true });
      return;
    }
    // a new chat's box, or a subagent: no chat is open then
    const circle = "circle" in p ? p.circle : null, draft = circle ? "circle:" + circle : null;
    swapChips(draftId(), draft);
    newCircle.current = circle;
    activeStoreRef.current?.flushCache();
    setActiveStore(null); activeStoreRef.current = null; activeIdRef.current = null;
    setEditing(null); setEditError(null); cwdRef.current = defaultCwd;
    restoreDraft(draft);
  };
  const dropPanel = () => {
    setMapPanel(null);
    if (!newCircle.current) return;
    swapChips(draftId(), null);
    newCircle.current = null;
    restoreDraft(activeIdRef.current);
  };
  // the step that opened it is undone; a panel turned to other chats since is shut where it is
  const closePanel = () => { const at = nav.current(); if (at?.panel && at.opened) history.back(); else { nav.unpanel(); dropPanel(); } };
  // A subagent's parent link, and a subagent picked in its chat's strip: a step of its own, as a tap on the
  // map is, and the map's selection goes there.
  const focusInPanel = (id: string) => {
    nav.focus(id, mapView.current);
    composeRef.current(panelFor(id));
    setMapGo((go) => ({ id, n: (go?.n ?? 0) + 1, quiet: true }));
  };
  // The panel's chat in the chat view; Back returns to the map with the panel as it was.
  const fullView = (chat: string) => { nav.open(chat, null); setChatShown(true); };
  const composeRef = useRef<(p: PanelAt, files?: File[]) => void>(() => {});
  composeRef.current = (p, files) => {
    (document.activeElement as HTMLElement | null)?.blur(); // the row lets the map go
    nav.panel(p);
    showPanel(p);
    if (files?.length) void addFiles(files);
  };
  useMapDrop(mapOpen, (chat, files) => composeRef.current({ chat }, files));
  // A new chat that got its id is a chat like any other.
  useEffect(() => {
    if (!mapPanel || !("circle" in mapPanel) || !activeStore || activeStore.id.startsWith("new-")) return;
    const p = { chat: activeStore.id, name: "New chat" };
    newCircle.current = null;
    nav.panel(p); setMapPanel(p);
  }, [activeStore?.id]);
  useEffect(() => { if (chatShown) setMapPanel(null); }, [chatShown]);
  const panelStore = useRef<ConvStore | null>(null);
  useEffect(() => {
    if (!mapPanel || !("chat" in mapPanel) || !activeStore) { panelStore.current = null; return; }
    if (activeStore.id === mapPanel.chat) { panelStore.current = activeStore; return; }
    if (panelStore.current !== activeStore) return; // another chat: the panel has not turned to it
    const p = { chat: activeStore.id, name: mapPanel.name };
    nav.panel(p); setMapPanel(p);
  }, [activeStore, activeStore?.id, mapPanel]);
  // #endregion
  const modelLabel = modelEntry?.label || prettyModel(model);
  // A built-in Claude model keeps the mark even when no list carries its row (a retired version).
  const modelIcon = modelEntry ? iconOf(modelEntry) : model.startsWith("claude-") ? CLAUDE_ICON : undefined;
  // Collapsed pill: drop any "(…)" qualifier so it stays short and single-line (e.g. "Opus
  // (1M context)" -> "Opus"). The dropdown row keeps the full name + description.
  // A provider's "(High)" is the effort, so it stays.
  const modelBtnLabel = modelProvider ? modelLabel : modelLabel.replace(/\s*\([^)]*\)\s*$/, "").trim() || modelLabel;
  // The menu in groups: Claude, then one per provider. Headings only when there is more than one.
  const modelGroups = useMemo(() => {
    const groups = new Map<string, Model[]>();
    for (const m of models) { const g = m.providerLabel ?? "Claude"; groups.set(g, [...(groups.get(g) ?? []), m]); }
    return [...groups];
  }, [models]);
  // The line under a held message (what it waits for and what it will run on, from the picks as they
  // are now) and under one that was held (what it ran on). The plan is named only to a person with one.
  const providerMark = useCallback((provider: string): React.ReactNode => { // one function while the models are the same: the map draws by it
    const svg = provider === "claude" ? CLAUDE_ICON : [...models, ...moreModels].find((m) => m.provider === provider)?.icon;
    return svg ? <ModelIcon svg={svg} /> : null;
  }, [models, moreModels]);
  const shortModel = (id: string) => {
    const all = [...models, ...moreModels], entry = all.find((m) => runsModel(m, canonicalModelId(id, all)));
    if (entry?.provider) return [entry.label, entry.efforts?.find((e) => e.model === id)?.label].filter(Boolean).join(" ");
    const l = entry?.label || prettyModel(id);
    return l.replace(/\s*\([^)]*\)\s*$/, "").trim() || l;
  };
  const everyPlan: PlanEntry[] = [...(planInfo?.plans ?? []), ...(planInfo?.providers ?? []).flatMap((p) => p.plans)];
  const planLabelOf = (id: string) => (id === "shared" ? "Shared" : everyPlan.find((p) => p.id === id)?.label || "Plan");
  const hasPlans = !!planInfo && (planInfo.plans.length > 1 || !!planInfo.providers?.some((p) => p.plans.length > 1));
  const heldOn = [modelPending ? modelBtnLabel : null, effortPending ? "Effort " + effortLabel : null, planPending ? planLabelOf(activePlan) : null].filter(Boolean).join(" · ");
  const heldNote = "Held until this answer finishes" + (heldOn ? ", then runs on " + heldOn : "") + ".";
  const ranNotes = items.map((it) => (it.kind === "user" && it.ranOn ? "Ran on " + shortModel(it.ranOn.model) + (hasPlans ? " · " + planLabelOf(it.ranOn.plan) : "") : "")).join("\n");
  const sendHeldNow = useCallback(() => { const s = activeStoreRef.current; if (s) void api.interrupt(s.id); }, []);

  // sidebar grouping — favorites pulled into their own section, the rest grouped by recency
  // Workers sit under the chat that started them (conv-tree.ts); a root is placed by its newest worker.
  const tree = useMemo(() => buildConvTree(convs, favorites), [convs, favorites]);
  const favNodes = useMemo(() => tree.roots.filter((n) => favorites.has(n.conv.sessionId)), [tree, favorites]);
  const groups = useMemo(() => {
    const g: { label: string; items: TreeNode<Conv>[] }[] = [];
    for (const n of tree.roots) {
      if (favorites.has(n.conv.sessionId)) continue;
      const l = groupLabel(n.latest); let last = g[g.length - 1]; if (!last || last.label !== l) { last = { label: l, items: [] }; g.push(last); } last.items.push(n);
    }
    return g;
  }, [tree, favorites]);
  const [openWorkers, setOpenWorkers] = useState<Set<string>>(loadOpenWorkers);
  const [orphansOpen, setOrphansOpen] = useState(loadOrphansOpen);
  const setWorkersOpen = useCallback((id: string, open: boolean) => setOpenWorkers((s) => {
    if (s.has(id) === open) return s;
    const n = new Set(s); if (open) n.add(id); else n.delete(id);
    saveOpenWorkers(n);
    return n;
  }), []);
  // Opening a nested worker opens its root, once: a later list refresh must not undo a collapse.
  const revealed = useRef<string | null>(null);
  useEffect(() => {
    if (revealed.current === activeId) return;
    revealed.current = null;
    const root = tree.roots.find((n) => workersOf(n).some((w) => w.sessionId === activeId));
    if (!root) return;
    revealed.current = activeId;
    setWorkersOpen(root.conv.sessionId, true);
  }, [activeId, tree, setWorkersOpen]);

  // A list too short to scroll never asks for its next page: fetch it, at most 5 in a row.
  useEffect(() => {
    const el = convListRef.current;
    if (!el || !hasMore || loadingMoreRef.current || search.trim() || autoPagesRef.current >= 5) return;
    if (el.scrollHeight > el.clientHeight + 1) return;
    autoPagesRef.current++;
    loadMoreConvs();
  }, [convs, hasMore, search, drawer, openWorkers, orphansOpen, loadMoreConvs]);
  useEffect(() => { if (drawer) autoPagesRef.current = 0; }, [drawer]);

  // Per-conversation status for the sidebar dot: queued > thinking > waiting-for-input > unread.
  // True when this conversation's activity is coming from a TERMINAL tab rather than the app, so the
  // dot can be shown in the terminal's own violet instead of the app's coral.
  const convIsTerminal = (c: Conv): boolean => !!(statuses[c.sessionId] as { terminal?: boolean } | undefined)?.terminal;
  const convStatus = (c: Conv): "queued" | "thinking" | "waiting" | "unread" | null => {
    if (c.pending || queuedIds.has(c.sessionId)) return "queued";
    const st = statuses[c.sessionId];
    // Waiting first: a pending ask_user question keeps the turn "busy" (the tool is still open), so
    // checking busy first showed the thinking dot and never said the chat was waiting on the user.
    if (st?.waiting) return "waiting";
    if (st?.busy) return "thinking";
    void readTick; // re-read lastRead when it bumps
    if (isUnread(c.sessionId, c.mtime, lastReadRef.current, activeId)) return "unread";
    return null;
  };
  const STATUS_LABEL: Record<string, string> = { queued: "Queued — will send", thinking: "Thinking…", waiting: "Waiting for your input", unread: "Unread activity" };
  // The count of a list of workers with the most urgent status among them; tapping it opens or closes the list.
  const workerPill = (workers: Conv[], open: boolean, toggle: () => void) => {
    const lead = leadWorker(workers, convStatus);
    return (
      <button className={"conv-workers" + (open ? " open" : "")} onClick={(e) => { e.stopPropagation(); toggle(); }} aria-expanded={open} aria-label="Workers" title="Workers">
        {lead && <span className={"conv-status " + lead.status + (convIsTerminal(lead.conv) ? " terminal" : "")} />}
        {workers.length}
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6" /></svg>
      </button>
    );
  };
  const popRef = useRef<() => void>(() => {});
  popRef.current = () => {
    const e: Entry = nav.current() ?? { chat: new URLSearchParams(location.search).get("c") };
    // Back and Forward step through what was picked on the map
    const step = e.chat === null && (e.focus ?? null) !== mapFocus;
    if (step) setMapGo((go) => ({ id: e.focus ?? "", n: (go?.n ?? 0) + 1, quiet: true }));
    if (e.chat === null && e.panel) { setChatShown(false); showPanel(e.panel); return; }
    if (e.chat === null && mapPanelRef.current && !chatShownRef.current) { setDrawer(false); dropPanel(); return; } // Back closes the composer: the map stays as it is
    const shown = e.chat === null ? !chatShownRef.current : chatShownRef.current && (e.chat || null) === activeIdRef.current;
    if (shown && (!e.view || step)) return;
    setDrawer(false);
    if (e.chat === null) {
      setChatShown(false);
      if (e.view && !step) { const view = e.view; setMapAt((a) => ({ view, n: (a?.n ?? 0) + 1 })); }
      return;
    }
    setChatShown(true);
    if (e.chat) void loadConv(e.chat); else newChat();
  };
  useEffect(() => {
    const c = new URLSearchParams(location.search).get("c");
    nav.start(chatShownRef.current ? c ?? "" : null, location.pathname + location.search);
    const kept = nav.current()?.panel; // a reload keeps the composer open
    if (kept && !chatShownRef.current) showPanel(kept);
    const onPop = () => popRef.current();
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  // The map's selection is the chat in focus: the sidebar row lights and an open panel turns to it.
  const focusChat = (chat: string | null, byPerson: boolean) => {
    setMapFocus(chat);
    if (!byPerson) return;
    nav.focus(chat, mapView.current);
    const p = mapPanelRef.current;
    if (chat && panelOn && p && panelFocus(p) !== chat) { const find = highlightRef.current; showPanel(panelFor(chat)); if (find) highlightRef.current = find; }
  };
  const focused = mapOpen ? mapFocus : activeId;
  // its row is brought into the list if it is off it, once per change, and never while a box is written in
  useEffect(() => {
    const list = convListRef.current;
    if (!mapOpen || !mapFocus || !list || !mayScrollList(document.activeElement?.tagName)) return;
    const row = list.querySelector(`.conv-item[data-chat="${CSS.escape(mapFocus)}"]`);
    if (row) list.scrollTop += intoList(row.getBoundingClientRect(), list.getBoundingClientRect());
  }, [mapFocus, mapOpen]);
  const pickChat = (id: string, find?: string) => {
    const pick = rowPick(mapOpen, panelOn);
    if (pick.fly) { setMapGo((go) => ({ id, n: (go?.n ?? 0) + 1 })); setDrawer(false); }
    if (pick.panel && find) highlightRef.current = find; // the panel turns to it with the map's selection (focusChat)
    if (!pick.view) return;
    nav.open(id, mapView.current);
    setChatShown(true);
    void loadConv(id, find);
  };
  // #region launcher (launcher.tsx): a chat goes where its sidebar row goes; anything else is shown on the map
  const launch = (f: Found, query: string) => {
    if (f.chat && !f.agent) { pickChat(f.chat, f.note ? query : undefined); return; }
    if (f.agent && chatShownRef.current) { pickChat(f.chat!); return; }
    if (chatShownRef.current) showMap();
    // a branch or a finished subagent comes back as itself, where the map does not show it
    if (f.object) reveal(f.object);
    setDrawer(false);
    // a subagent is a chat of its own: selected on the map, and an open panel turns to it
    const id = f.agent ? subFocus(f.chat!, f.agent) : f.id;
    setMapGo((go) => ({ id, n: (go?.n ?? 0) + 1, plain: true, row: f.object ? undefined : f.row }));
  };
  // #endregion
  // #region chat links (chat-links.ts)
  const [linkMiss, setLinkMiss] = useState("");
  useEffect(() => listenForChatLinks({ open: (id) => openChatRef.current(id), missing: setLinkMiss }), []);
  useEffect(() => { if (!linkMiss) return; const t = setTimeout(() => setLinkMiss(""), 3000); return () => clearTimeout(t); }, [linkMiss]);
  useEffect(() => {
    const read = () => { if (document.visibilityState === "visible") void loadChats(); };
    void loadChats();
    const t = setInterval(read, 60_000);
    document.addEventListener("visibilitychange", read);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", read); };
  }, []);
  const titled = useMemo(() => convs.map((c) => c.sessionId + c.title).sort().join(), [convs]); // not their times, which move all day
  useEffect(() => { const t = setTimeout(() => void loadChats(), 1000); return () => clearTimeout(t); }, [titled]); // a new or renamed chat
  useEffect(() => {
    setChatLook({
      status: (c) => { const s = statuses[c.id]; return s?.waiting ? "waiting" : s?.busy ? "thinking" : isUnread(c.id, c.mtime, lastReadRef.current, activeId) ? "unread" : null; },
      icon: (provider) => (provider === "claude" ? CLAUDE_ICON : [...models, ...moreModels].find((m) => m.provider === provider)?.icon),
    });
  }, [statuses, readTick, activeId, models, moreModels]);
  // #endregion
  const openNotice = (id: string) => { pickChat(id); setDrawer(false); }; // over the map, as a sidebar row
  // A chat link goes where a sidebar row goes: pickChat. Over the map its flight selects the chat, and the
  // focus owner (focusChat) takes it from there: the history step, the open panel, the lit row.
  const openChatRef = useRef(openNotice);
  openChatRef.current = openNotice;
  const renderConv = (c: Conv, depth = 0, pill: React.ReactNode = null) => {
    const nest = depth ? " nested" : "";
    const indent = depth ? ({ "--depth": Math.min(depth, 3) } as React.CSSProperties) : undefined;
    const fav = favorites.has(c.sessionId);
    const status = convStatus(c);
    if (c.pending) {
      // Started offline, not sent yet: clock icon + muted, not openable until it drains.
      return (
        <div key={c.sessionId} className={"conv-item pending" + nest + (c.sessionId === activeId ? " active" : "")} style={indent} title={"Queued — tap to view. " + c.title} onClick={() => viewPending(c)}>
          <svg className="conv-ic" width="15" height="15" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.7" /><path d="M12 7v5l3 2" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
          <span className="conv-title">{c.title}</span>
          <span className="conv-pending-tag">Queued</span>
        </div>
      );
    }
    return (
      <div key={c.sessionId} data-chat={c.sessionId} className={"conv-item" + nest + (c.sessionId === focused ? " active" : "")} style={indent} title={c.title} onClick={() => pickChat(c.sessionId, search.trim() || undefined)} {...longPressBind((x, y) => setConvMenu({ x, y, id: c.sessionId, title: c.title, fav }))}>
        {status
          ? <span className={"conv-status " + status + (convIsTerminal(c) ? " terminal" : "")} title={STATUS_LABEL[status]} aria-label={STATUS_LABEL[status]} />
          : <svg className="conv-ic" width="15" height="15" viewBox="0 0 24 24" fill="none"><path d="M21 11.5a8.5 8.5 0 0 1-9 8.32 8.5 8.5 0 0 1-3.6-.8L3 20l1.3-3.9A8.5 8.5 0 1 1 21 11.5z" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>}
        <span className={"conv-title" + (status === "unread" ? " unread" : "")}>{c.title}</span>
        {pill}
        <button className={"conv-star" + (fav ? " on" : "")} onClick={(e) => { e.stopPropagation(); toggleFav(c.sessionId); }} aria-label={fav ? "Unfavorite" : "Favorite"} title={fav ? "Unfavorite" : "Favorite"}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill={fav ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26" /></svg>
        </button>
      </div>
    );
  };

  // A root opens and closes its whole subtree; workers below it have no toggle of their own.
  const renderNode = (n: TreeNode<Conv>, depth = 0): React.ReactNode => {
    const id = n.conv.sessionId, open = depth > 0 || openWorkers.has(id);
    const pill = depth === 0 && n.workers.length ? workerPill(workersOf(n), open, () => setWorkersOpen(id, !open)) : null;
    return (
      <React.Fragment key={id}>
        {renderConv(n.conv, depth, pill)}
        {open && n.workers.map((w) => renderNode(w, depth + 1))}
      </React.Fragment>
    );
  };
  const toggleOrphans = () => { saveOrphansOpen(!orphansOpen); setOrphansOpen(!orphansOpen); };

  // search view: loaded chats filtered at once + the server's title matches, then its message matches (without those)
  const q = search.trim();
  const titleMatches = q ? mergeTitleMatches(convs, searchTitles, q) : [];
  const titleIds = new Set(titleMatches.map((c) => c.sessionId));
  const contentMatches = searchHits.filter((h) => !titleIds.has(h.sessionId));

  // The thread is built here, memoised, so that typing in the composer (which re-renders App on every
  // keystroke) does not rebuild or reconcile it: React skips a subtree whose element is referentially
  // unchanged. Only a real thread input — new/edited items, the window growing, turn state — rebuilds
  // it. Blocks before the window are not mounted at all; scrolling up grows it from memory.
  // It is built in chunks (thread-chunks.ts): only a chunk whose items or state changed is built again.
  const sendState = activeStore?.sendState ?? null;
  const chunkCache = useRef(new ChunkCache<React.ReactElement>());
  const threadNodes = useMemo(() => {
    const view = showStatusThoughts(items); // same length and indices as the store
    const ranNoteAt = ranNotes.split("\n");
    const rows = threadRows({
      view, busy, convId: activeId, role: roleLabel, onAnswer: answerAsk, onMenu: onMsgMenu, onOpenArtifact: setArtifact, reading, sending: sendState,
      note: (i) => { const cur = view[i]!; return cur.kind !== "user" ? undefined : cur.held ? (cur.wait ? "Queued until compaction ends" : heldNote) : cur.ranOn ? ranNoteAt[i] : undefined; },
      onSendNow: sendHeldNow,
      after: (run, key, nodes) => {
        const browser = run.flatMap((x) => (x.kind === "tool" && isBrowserTool(x.name) ? [x] : []));
        if (browser.length && browserReady) {
          const url = browser.map((x) => (x.input as { url?: unknown } | null)?.url).filter((u) => typeof u === "string").at(-1) as string | undefined;
          nodes.push(<BrowserCard key={"br" + key} page={(url ?? "").replace(/^https?:\/\/(www\.)?/, "").slice(0, 80)} onOpen={() => setSide({ browser: { chat: activeId } })} />);
        }
        const term = run.flatMap((x) => (x.kind === "tool" && isTerminalTool(x.name) ? [x] : []));
        if (term.length && terminalReady) {
          const command = term.map((x) => (x.input as { command?: unknown } | null)?.command).filter((u) => typeof u === "string").at(-1) as string | undefined;
          nodes.push(<TerminalCard key={"te" + key} command={(command ?? "").split("\n")[0].slice(0, 80)} onOpen={() => setSide({ terminal: { chat: activeId } })} />);
        }
      },
    });
    const { build: buildChunk, settled: settledTasks, lastUserIdx, firstCopied } = rows;
    const day = new Date().toDateString();
    // A chunk starts at a message: runs of tools and thoughts draw as one row, and the gap above a
    // message is the same everywhere (styles.css .chunk).
    const starts = chunkStarts(view.length, (i) => view[i]!.kind !== "user" && view[i]!.kind !== "assistant");
    // Only the tail is mounted, in whole chunks. Blocks still read their neighbours out of the FULL
    // array, so the role label and turn-final footer stay correct at the window edge.
    const shared = [day, activeId, roleLabel, answerAsk, onMsgMenu, setArtifact, heldNote, sendHeldNow, browserReady, terminalReady];
    const mounted = starts.slice(chunkOf(starts, Math.max(0, view.length - visible)));
    const out = mounted.map((from, k) => {
      const to = mounted[k + 1] ?? view.length;
      const here = (i: number | undefined) => i !== undefined && i >= from && i < to;
      const hidden: number[] = []; for (const i of settledTasks) if (here(i)) hidden.push(i);
      const deps = [
        ...shared, to, to === view.length && busy, here(lastUserIdx) ? lastUserIdx : -1, here(lastUserIdx) ? sendState : null,
        here(reading?.i) ? reading : null, here(firstCopied), hidden.join(), ranNoteAt.slice(from, to).join("\n"),
        view[from - 1], ...view.slice(from, to), view[to],
      ];
      return chunkCache.current.get(from, deps, () => <ThreadChunk key={"c" + from} tail={to === view.length}>{buildChunk(from, to)}</ThreadChunk>);
    });
    chunkCache.current.keep(new Set(mounted));
    return out;
  }, [items, visible, busy, activeId, sendState, reading, answerAsk, onMsgMenu, setArtifact, heldNote, ranNotes, sendHeldNow, browserReady, terminalReady]);

  // The message list and the box: in the chat view, or in the composer over the map.
  const thread = (
    <div className="scroll" onPointerDownCapture={(e) => { if ((e.target as Element).closest("[data-open-ask]")) tapAsk(); }} ref={scrollRef} onScroll={onThreadScroll} {...trail.handlers}>
      {items.length === 0 && !heldHere ? (
        <EmptyThread since={loadSince} failed={loadFailed} panelChat={panelOn && !!mapPanel && "chat" in mapPanel}>
          <div className="empty">
            <h2>What can I help with?</h2>
            <div>Ask anything. This drives Claude Code in {cwdRef.current || "your project"}.</div>
          </div>
        </EmptyThread>
      ) : (
        <div className="thread">
          {threadNodes}
          <HeldSends convKey={activeId} />
          {compacting && <CompactionBanner start={activeStore?.compactStart ?? 0} />}
          {!compacting && phase !== "idle" && phase !== "thinking" && phase !== "writing" && <PhaseLine phase={phase} since={phaseSince} detail={phaseDetail} />}
          {busy && phase === "idle" && !compacting && items[items.length - 1]?.kind === "user" && (<div className="msg bubble-assistant"><div className="typing"><span></span><span></span><span></span></div></div>)}
        </div>
      )}
    </div>

  );
  const composer = (
    <div className="composer-wrap">
      {!atBottom && items.length > 0 && (
        <button className={"jump-latest" + (pendingAsk ? " inline" : "")} onClick={jumpToLatest} title="Jump to latest" aria-label="Jump to latest">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 5v14M6 13l6 6 6-6" /></svg>
        </button>
      )}
      <SpawnedWork items={items} sessionId={activeId} onJump={jumpToAgent} onOpenConversation={openHere} onOpenSubagent={mapOpen && activeId ? (key) => focusInPanel(subFocus(activeId, key)) : undefined} />
      {todos && <TodoChecklist todos={todos} />}
      {typingNow && pendingAsk && (
        // the bar over the box: a press keeps the focus, the click goes to the card
        <button type="button" className="ask-bar" onPointerDown={(e) => e.preventDefault()} onClick={() => { tapAsk(); heldAsk.current = null; taRef.current?.blur(); setBoxFocused(false); landAsk.current = Date.now() + ASK_LAND_MS; setAskTap((n) => n + 1); }}>Question</button>
      )}
      {modelError && (
        <div className="edit-banner error" role="alert">
          <span>{modelError}</span>
          {rationRetry?.line === modelError && <button className="settings-select" onClick={() => {
            const retry = rationRetry;
            setRationRetry(null); setModelError(null);
            void api.rationBypass({ provider: retry.provider, model: retry.model }).then((r) => { if (r.error) setModelError(r.error); else { setRationAsked((n) => n + 1); retry.run(); } })
              .catch((e) => { console.error("[ration] bypass", e); setModelError("Bypass failed"); });
          }}>Bypass</button>}
          <button onClick={() => setModelError(null)} aria-label="Dismiss">×</button>
        </div>
      )}
      {editing && (
        <div className={"edit-banner" + (editError ? " error" : "")} role={editError ? "alert" : undefined}>
          <span>{editError || "Editing your message — this rewinds the chat and reruns from here, undoing any file changes since."}</span>
          <button onClick={cancelEdit} aria-label="Cancel edit">×</button>
        </div>
      )}
      <div className={"composer" + (dragOver ? " drag-over" : "")} onDrop={onDrop} onDragOver={onDragOver} onDragLeave={() => setDragOver(false)}>
        {chips.length > 0 && (
          <div className="attach-row">
            {chips.map((u) => (
              <div className="chip-col" key={u.id}>
                <UploadChip u={u} onRetry={() => uploads.retry(u.id)} onRemove={() => { uploads.remove(u.id); setAttachments((x) => x.filter((id) => id !== u.id)); }} />
                {u.status === "failed" && <div className="chip-err" role="alert">{failLine(u.reason || "unknown")}</div>}
              </div>
            ))}
          </div>
        )}
        <textarea ref={taRef} value={input} onChange={onInput} onKeyDown={onKey} onFocus={() => setBoxFocused(true)} onBlur={() => setBoxFocused(false)} onPaste={onPaste} rows={1} placeholder={pendingAsk && !pendingAsk.approval && !(pendingAsk.askId in typedOver.current) ? "Answer the question above…" : panelOn && mapPanel && "circle" in mapPanel ? "Message" : `Reply to ${roleLabel || "Claude"}...`} />
        <div className="composer-actions">
          {/* Photo/gallery picker: accept=image/* makes Android/iOS open the photo library (with a
              camera option), not the file browser. The paperclip stays for any-file attachments. */}
          <label className="act-btn" title="Add photo">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><rect x="3" y="5" width="18" height="14" rx="2" stroke="currentColor" strokeWidth="1.7" /><circle cx="8.5" cy="10" r="1.6" fill="currentColor" /><path d="M4 17l5-4 4 3 3-2 4 3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
            <input type="file" accept="image/*" multiple style={{ display: "none" }} onChange={onFile} />
          </label>
          <label className="act-btn" title="Attach file">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M21 12.5l-8.5 8.5a5 5 0 01-7-7L14 5.5a3.3 3.3 0 014.7 4.7l-9.2 9.2a1.6 1.6 0 01-2.3-2.3l8.5-8.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
            <input type="file" multiple style={{ display: "none" }} onChange={onFile} />
          </label>
          <button className={"act-btn" + connDot} onClick={() => setConnOpen(true)} aria-label="Connections" title={connTitle}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M9 7V4a1 1 0 0 1 1-1h1a1 1 0 0 1 1 1v3M15 7V4a1 1 0 0 0-1-1M7 7h10l-.6 9a3 3 0 0 1-3 2.8H10.6a3 3 0 0 1-3-2.8L7 7z" /><path d="M12 18v3" /></svg>
          </button>
          <PluginComposerButtons convId={activeId} />
          <div className="spacer" />
          {dictation.available && (
            <button
              className={"act-btn dictate-btn" + (dictation.active ? " rec" : "") + (dictation.tidying ? " tidying" : "")}
              onClick={toggleDictation}
              style={dictation.active ? ({ "--lvl": String(0.85 + dictation.level * 0.4) } as any) : undefined}
              title={dictation.active ? "Stop dictating" : dictation.error || "Dictate — speak to type into the message box (does not send)"}
              aria-label="Dictate"
              aria-pressed={dictation.active}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z" stroke="currentColor" strokeWidth="1.7" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
            </button>
          )}
          {voiceAvail && (
            <button className="act-btn voice-open-btn" onClick={() => setVoiceOpen(true)} title="Voice mode — hands-free spoken conversation, Claude talks back">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M4 13v-1a8 8 0 0 1 16 0v1" /><path d="M4 13h2.5a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" /><path d="M20 13h-2.5a1 1 0 0 0-1 1v3a1 1 0 0 0 1 1H19a1 1 0 0 0 1-1z" /><path d="M18 18v1a2 2 0 0 1-2 2h-3" /></svg>
            </button>
          )}
          {busy && activeStore?.connected && (
            <button className="send-btn stop-btn" onClick={stop} title="Stop the current turn">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
            </button>
          )}
          <button className="send-btn" onClick={doSend} disabled={(!input.trim() && !chips.length) || failedChips || (!!editing && uploadingChips)} title={busy ? "Queue this message (sent after the current turn)" : "Send"}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M12 20V5M6 11l6-6 6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
        </div>
      </div>
      <div className="composer-foot">
        {phone ? (
          <div className="model-picker up">
            <button className={"model-btn" + (modelPending || effortPending || planPending ? " pending" : "")} title={modelPending || effortPending || planPending ? PENDING_TIP : modelLabel} aria-label={`Chat settings: ${modelBtnLabel}`} aria-haspopup="dialog" onClick={() => { if (!models.length) loadModelsRef.current(); setChatSettings(true); }}>
              {modelIcon && <ModelIcon svg={modelIcon} />}
              <span>{modelBtnLabel}</span>
            </button>
          </div>
        ) : (<>
        <div className="model-picker up">
          <button className={"model-btn" + (modelPending ? " pending" : "")} title={modelPending ? PENDING_TIP : modelLabel} aria-label={modelBtnLabel} onClick={() => { if (!models.length) loadModelsRef.current(); setPlanMenuOpen(false); setEffortMenuOpen(false); setMenuOpen((o) => !o); }}>
            {modelIcon && <ModelIcon svg={modelIcon} />}
            <span>{modelBtnLabel}</span>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
          {menuOpen && (
            <div className="model-menu" onMouseLeave={() => setMenuOpen(false)}>
              {modelGroups.map(([group, list], g) => (
                <React.Fragment key={group}>
                  {g > 0 && <div className="model-sep" role="separator" />}
                  {list.map((m) => (
                    <button key={m.id} className="model-row" onClick={() => onPickModel(modelAt(m, effortNow?.id))}>
                      <span className="model-line"><ModelIcon svg={iconOf(m)} /><span className="model-name">{m.label}</span>{runsModel(m, model) && <span className="dot">●</span>}</span>
                      {m.description && <span className="model-desc">{m.description}</span>}
                    </button>
                  ))}
                </React.Fragment>
              ))}
              {modelErrors.map((e) => <div key={e.provider} className="model-error"><ModelIcon svg={e.icon} />{e.error}</div>)}
              {moreModels.length > 0 && <button className="model-other" onClick={() => { setMenuOpen(false); setOtherOpen(true); }}>Other versions…</button>}
            </div>
          )}
        </div>
        {effortValue && (
          <div className="model-picker up effort-picker">
            <button className={"model-btn" + (modelPending || effortPending ? " pending" : "")} title={modelPending || effortPending ? PENDING_TIP : effortLabel} aria-label={`Effort: ${effortLabel}`} onClick={() => { setMenuOpen(false); setPlanMenuOpen(false); setEffortMenuOpen((o) => !o); }}>
              <span>{effortLabel}</span>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
            {effortMenuOpen && (
              <div className="model-menu" aria-label="Effort" onMouseLeave={() => setEffortMenuOpen(false)}>
                {effortOptions.map((e) => (
                  <button key={e.id} onClick={() => void onPickEffort(e.id)}>
                    <span>{e.label}</span>{e.id === effortValue && <span className="dot">●</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {planList.length > 1 && (
          <div className="model-picker up plan-picker">
            <button className={"model-btn" + (planPending ? " pending" : "")} title={planPending ? PENDING_TIP : undefined} onClick={() => { setMenuOpen(false); setEffortMenuOpen(false); setPlanMenuOpen((o) => !o); }}>
              <span>{planList.find((p) => p.id === activePlan)?.label || activePlan}</span>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
            {planMenuOpen && (
              <div className="model-menu" onMouseLeave={() => setPlanMenuOpen(false)}>
                {planList.map((p) => (
                  <button key={p.id} className={"model-row" + (needsSignIn(p, planFlow) ? " signed-out" : "")} onClick={() => onPickPlan(p.id)}>
                    <span className="model-line">{p.label}{needsSignIn(p, planFlow) && <span className="model-note">{"Sign-in needed"}</span>}{p.id === activePlan && <span className="dot">●</span>}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        </>)}
        <div className="cf-spacer" />
        {usage5h && (
          <a className="usage-chip" href={usage5h.url} target="_blank" rel="noreferrer" title="Output tokens in the last 5 hours — open the usage dashboard">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 3v18h18" /><path d="M7 14l4-4 3 3 5-6" /></svg>
            <span>{fmtTokens(usage5h.output5h)}</span>
          </a>
        )}
        {/* the active chat's own limit: the Claude subscription, or the provider plan's */}
        <SubscriptionChip sub={modelProvider ? (planUsage?.fiveHour ? { available: true, fiveHour: planUsage.fiveHour, sevenDay: planUsage.sevenDay } as Subscription : null) : subscription} url={usage5h?.url} />
        {activeId && context && <ContextRing pct={context.percentage} total={context.total} max={context.max} onCompact={doCompact} busy={compacting} estimated={context.estimated} />}
      </div>
    </div>
  );
  const titleNow = panelOn && mapPanel && "circle" in mapPanel ? `New chat · ${mapPanel.name}`
    : activeId ? convs.find((c) => c.sessionId === activeId)?.title || (panelOn && mapPanel && "chat" in mapPanel && mapPanel.name) || "Conversation" : "New chat";
  // The chat view, for the page and for the panel over the map (chatview.tsx).
  const chatView = (box: ChatBox) => {
    const props: ChatViewProps = {
      box, thread, composer,
      head: {
        title: titleNow,
        renaming: editingTitle ? { draft: titleDraft, onDraft: setTitleDraft, onSave: () => void saveTitle(), onCancel: () => setEditingTitle(false) } : null,
        onRename: activeId ? startRename : undefined,
        browser: browserReady ? { open: !!browserView, toggle: () => setSide(browserView ? null : { browser: { chat: activeId } }) } : undefined,
        terminal: terminalReady ? { open: !!terminalView, toggle: () => setSide(terminalView ? null : { terminal: { chat: activeId } }) } : undefined,
        model: modelBtnLabel,
        onMenu: () => setDrawer((d) => !d),
        onFull: mapPanel && "chat" in mapPanel ? () => fullView(mapPanel.chat) : undefined,
        onClose: closePanel,
      },
      bars: noPlan ? null : ownPlanLabel !== null ? <PlanLimitsBar name={ownPlanLabel} u={planUsage} /> : <><UsageNotesBar /><RationBar fableSelected={fableSelected} own={null} /></>,
      status: (<>
        <LoadStatus since={loadSince} failed={loadFailed} rows={items.length > 0 || !!heldHere} onRetry={() => { if (activeId) void loadConv(activeId, undefined, { retry: true }); }} />
        {(!online || !reachable || queued > 0) && (
          <div className={"net-banner" + (!online ? "" : !reachable ? " warn" : " sending")}>
            {!online
              ? (queued > 0 ? `Offline — ${queued} message${queued > 1 ? "s" : ""} queued, will send when you reconnect` : "You're offline — cached conversations available")
              : !reachable
                ? (queued > 0 ? `Connection unstable — retrying ${queued} queued message${queued > 1 ? "s" : ""}…` : "Connection unstable — retrying…")
                : `Sending ${queued} queued message${queued > 1 ? "s" : ""}…`}
          </div>
        )}
      </>),
      keys: { covered: box === "full" && mapOpen, list: scrollRef, box: taRef, trail, toTop: jumpToTop, toLatest: jumpToLatest },
    };
    return <ChatView {...props} />;
  };
  const subView = (id: string) => {
    const at = parseSub(id)!;
    return (
      <SubChat key={id} sub={id} parentTitle={convs.find((c) => c.sessionId === at.chat)?.title || "Chat"} onParent={() => focusInPanel(at.chat)} onClose={closePanel}
        onGone={() => composeRef.current({ chat: at.chat })} /* the same step: Back does not meet it again */
        modelName={shortModel} fold={foldEvents}
        bars={noPlan ? null : <><UsageNotesBar /><RationBar fableSelected={false} own={null} /></>}
        status={!online || !reachable ? <div className={"net-banner" + (!online ? "" : " warn")}>{!online ? "Offline" : "Connection unstable"}</div> : null}
        rows={(items, busy, visible) => <SubRows items={items} busy={busy} convId={at.chat} visible={visible} onMenu={onSubMenu} onOpenArtifact={setArtifact} reading={reading} />} />
    );
  };
  const ui = (
    <div className={"app" + (drawer ? " drawer-open" : "")} onTouchStart={onAppTouchStart} onTouchMove={onAppTouchMove} onTouchEnd={onAppTouchEnd}>
      {linkMiss && <div className="chat-miss" role="status">{linkMiss}</div>}
      <Launcher search={api.search} onGo={launch} />
      <NoticeToasts open={mapOpen ? (panelOn && mapPanel && "chat" in mapPanel ? mapPanel.chat : null) : activeId} onOpen={openNotice} />
      {updateAvail && (
        <div className="update-toast" role="status">
          <span>A new version is available.</span>
          <button className="ut-reload" onClick={hardRefresh}>Reload</button>
          <button className="ut-dismiss" onClick={() => setUpdateAvail(false)} aria-label="Dismiss">×</button>
        </div>
      )}
      {wrapPrompt && wrapShow && !wrappedOpen && wrappedYear && (
        <WrappedAnnounce year={wrappedYear} onOpen={() => setWrappedOpen(true)} onDismiss={() => recordWrappedSeen("dismissed")} onLater={() => { wrapSeenHere.current = true; setWrapPrompt(false); setWrapShow(false); }} />
      )}
      {update && updateShow && !wrapPrompt && !wrappedOpen && <UpdateDialog version={update.version} items={update.items} onClose={closeUpdate} />}
      {phone && chatSettings && <ChatSettings errors={modelErrors} onClose={closeChatSettings} settings={chatSettingsList()} />}
      {setup && <ProviderSetup row={setup.row} first={!!setup.pick} busy={!!setup.sending} onAnswer={(a) => void answerSetup(a)} onClose={closeSetup} />}
      {handoff && (
        <div className="modal-scrim" onClick={() => setHandoff(null)}>
          <div className="modal handoff-modal" role="dialog" aria-modal="true" aria-label={`New chat on ${handoff.label}`} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">New chat on {handoff.label}</div>
            <p>{handoff.to} cannot continue a {handoff.from} chat. The conversation is copied into a new chat; this chat stays as it is.</p>
            <div className="handoff-actions">
              <button onClick={() => setHandoff(null)}>Cancel</button>
              <button className="primary" autoFocus disabled={handoff.sending} onClick={() => void doHandoff()}>Continue</button>
            </div>
          </div>
        </div>
      )}
      {limitToast && !modelProvider && (
        <div className="limit-toast" role="status">
          <svg className="lt-ico" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 9v4" /><path d="M12 17h.01" /><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /></svg>
          <span>
            Close to the session limit — about {limitToast.left}% left{limitToast.resetIn && limitToast.resetIn !== "now" ? `, resets in ${limitToast.resetIn}` : ""}.
            {limitToast.n >= 2 ? ` ${limitToast.n} people are sharing it right now.` : ""}
          </span>
          <button className="ut-dismiss" onClick={() => { limitDismissed.current = true; setLimitToast(null); }} aria-label="Dismiss">×</button>
        </div>
      )}
      {otherOpen && (
        <div className="modal-scrim" onClick={() => setOtherOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">Choose a model<button className="modal-x" onClick={() => setOtherOpen(false)} aria-label="Close">×</button></div>
            <div className="modal-list">
              {moreModels.map((m) => {
                const active = baseModelId(m.id) === baseModelId(model); // match across [1m]/alias variants, not just exact id
                return (
                  <button key={m.id} className={active ? "active" : ""} onClick={() => onPickModel(m.id)}>
                    <span className="mm-label"><ModelIcon svg={iconOf(m)} />{m.label}</span>
                    <span className="mm-id">{m.id}</span>
                    {active && <span className="dot">●</span>}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
      {settingsOpen && (
        <div className="modal-scrim" onClick={() => setSettingsOpen(false)}>
          <div className="modal settings-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">Settings<button className="modal-x" onClick={() => setSettingsOpen(false)} aria-label="Close">×</button></div>
            <div className="settings-body">
              <div className="settings-section">Appearance</div>
              <label className="settings-row">
                <span className="settings-row-main">
                  <span className="settings-row-title">Theme</span>
                  <span className="settings-row-desc">Dark, light, or follow your device. Saved per device.</span>
                </span>
                <select className="settings-select" value={theme} onChange={(e) => setTheme(e.target.value as ThemePref)}>
                  <option value="dark">Dark</option>
                  <option value="light">Light</option>
                  <option value="system">System</option>
                  {pluginThemes.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                </select>
              </label>
              <PlanSettings info={planInfo} setInfo={setPlanInfo} connect={connect} connectPlan={connectPlan} onSetup={(row) => { setSettingsOpen(false); setSetup({ row }); }} />
              <PluginManager />
              <PluginSettings convId={activeId} />
              <div className="settings-section">Notifications</div>
              <label className="settings-row">
                <span className="settings-row-main">
                  <span className="settings-row-title">Push notifications</span>
                  <span className="settings-row-desc">
                    {pushSupported()
                      ? ""
                      : isIOSDevice()
                        ? "Install this to your Home Screen first, then come back and turn this on."
                        : "This browser cannot do push notifications."}
                  </span>
                  {pushErr && <span className="settings-row-desc settings-row-err">{pushErr}</span>}
                </span>
                <button
                  role="switch"
                  aria-checked={!!pushOn}
                  disabled={pushBusy || !pushSupported()}
                  className={"toggle" + (pushOn ? " on" : "") + (pushBusy ? " busy" : "")}
                  onClick={() => void togglePush()}
                ><span className="knob" /></button>
              </label>
              <PushKinds />
              <div className="settings-section">Voice</div>
              <label className="settings-row">
                <span className="settings-row-main">
                  <span className="settings-row-title">Tidy up dictation</span>
                  <span className="settings-row-desc">When you finish dictating, pass the transcript through Claude Haiku to fix punctuation, drop the ums, and spell project names properly. Adds a second or so; turn it off for raw Whisper output.</span>
                </span>
                <button role="switch" aria-checked={dictTidy} className={"toggle" + (dictTidy ? " on" : "")} onClick={() => setDictTidy(!dictTidy)}><span className="knob" /></button>
              </label>
              <label className="settings-row">
                <span className="settings-row-main">
                  <span className="settings-row-title">Skip the running commentary</span>
                  <span className="settings-row-desc">In voice mode, stay quiet while Claude works and read back only the answer. It still reads as the answer streams in, so you hear the first sentence while the rest is still being written.</span>
                </span>
                <button role="switch" aria-checked={speakFinalOnly} className={"toggle" + (speakFinalOnly ? " on" : "")} onClick={() => setSpeakFinal(!speakFinalOnly)}><span className="knob" /></button>
              </label>
              <label className="settings-row">
                <span className="settings-row-main">
                  <span className="settings-row-title">Tap to talk</span>
                  <span className="settings-row-desc">Open the mic only when you tap, instead of listening the whole time. Better in the car: the phone stays off the hands-free call profile between turns, so replies play as loud media and your music can duck and resume.</span>
                </span>
                <button role="switch" aria-checked={tapToTalk} className={"toggle" + (tapToTalk ? " on" : "")} onClick={() => setTapToTalk(!tapToTalk)}><span className="knob" /></button>
              </label>
              {voices.length > 0 && (
                <label className="settings-row">
                  <span className="settings-row-main">
                    <span className="settings-row-title">Voice</span>
                    <span className="settings-row-desc">Which text-to-speech voice reads replies aloud (voice mode and read-aloud).</span>
                  </span>
                  <select className="settings-select" value={ttsVoice} onChange={(e) => setTtsVoice(e.target.value)}>
                    {voices.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
                  </select>
                </label>
              )}
            </div>
          </div>
        </div>
      )}
      <div className="scrim" onClick={() => setDrawer(false)} />
      <ConnectionsModal open={connOpen} onClose={() => setConnOpen(false)} activeId={activeId} />
      {wrappedOpen && (
        <React.Suspense fallback={null}>
          <WrappedOverlay year={wrappedYear ?? undefined} onClose={() => { setWrappedOpen(false); if (new URLSearchParams(location.search).get("wrapped")) { const u = new URL(location.href); u.searchParams.delete("wrapped"); history.replaceState(history.state, "", u); } }} />
        </React.Suspense>
      )}
      <aside className="sidebar">
        <div className="sb-head">
          <span className="brand">Claude</span>
          <NoticeTray onOpen={openNotice} />
          <button className="sb-gear" onClick={() => setSettingsOpen(true)} aria-label="Settings" title="Settings">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>
          </button>
          <button className={"sb-gear" + connDot} onClick={() => setConnOpen(true)} aria-label="Connections" title={connTitle}>
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="2.6" /><circle cx="5" cy="5" r="2" /><circle cx="19" cy="5" r="2" /><circle cx="12" cy="20" r="2" /><path d="M10.2 10.2 6.4 6.4M13.8 10.2l3.8-3.8M12 14.6V18" /></svg>
          </button>
        </div>
        <button className="new-chat" onClick={newChat}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
          New chat
        </button>
        <div className="sb-search">
          <svg className="sb-search-ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" /></svg>
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search chats & messages"
            onKeyDown={(e) => { if (e.key === "Enter" && mapOpen) { e.currentTarget.blur(); setMapEnter((n) => n + 1); setDrawer(false); } }} />
          {search && <button className="sb-search-x" onClick={() => setSearch("")} aria-label="Clear search">×</button>}
        </div>
        <div className="conv-list" ref={convListRef} onScroll={(e) => {
          if (q) return; // search view isn't paginated
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 320) loadMoreConvs();
        }}>
          {q ? (
            <div>
              {titleMatches.length > 0 && (<><div className="conv-group-label">Conversations</div>{titleMatches.map((c) => renderConv(c))}</>)}
              {(contentMatches.length > 0 || searching) && <div className="conv-group-label">Messages{searching ? " …" : ""}</div>}
              {contentMatches.map((h) => (
                <div key={h.sessionId} className={"conv-item search-hit" + (h.sessionId === focused ? " active" : "")} title={h.title} onClick={() => pickChat(h.sessionId, q)}>
                  <div className="hit-title">{h.title}{h.count > 1 && <span className="hit-count">{h.count}</span>}</div>
                  <div className="hit-snippet">{h.snippet}</div>
                </div>
              ))}
              {indexBuild !== null && <div className="conv-group-label">Index build {indexBuild}%</div>}
              {searchError
                ? <div className="conv-group-label">Search failed: {searchError}</div>
                : !titleMatches.length && !contentMatches.length && !searching && indexBuild === null && <div className="conv-group-label">No matches</div>}
            </div>
          ) : (
            <>
              {favNodes.length > 0 && (
                <div>
                  <div className="conv-group-label">Favorites</div>
                  {favNodes.map((n) => renderNode(n))}
                </div>
              )}
              {groups.map((g) => (
                <div key={g.label}>
                  <div className="conv-group-label">{g.label}</div>
                  {g.items.map((n) => renderNode(n))}
                </div>
              ))}
              {!convs.length && <div className="conv-group-label">No conversations yet</div>}
              {hasMore && <div className="conv-group-label conv-more" onClick={loadMoreConvs}>Load more…</div>}
              {tree.orphans.length > 0 && (
                <div>
                  <div className="conv-group-label conv-orphans" onClick={toggleOrphans}>Workers{workerPill(tree.orphans, orphansOpen, toggleOrphans)}</div>
                  {orphansOpen && tree.orphans.map((c) => renderConv(c))}
                </div>
              )}
            </>
          )}
        </div>
        <div className="sb-foot">
          <button className="term-link wrapped-link" onClick={() => { setWrappedOpen(true); setDrawer(false); }}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none"><path d="M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6L12 16.5 6.6 19.5l1.2-6L3.300 9.300l6.100-.7z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" /></svg>
            Wrapped{wrappedYear ? " " + wrappedYear : ""}
          </button>
          <button className={"term-link map-link" + (mapOpen ? " on" : "")} aria-current={mapOpen ? "page" : undefined} onClick={() => { showMap(); setDrawer(false); }}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="12" cy="5" r="2.5" /><circle cx="5" cy="19" r="2.5" /><circle cx="19" cy="19" r="2.5" /><path d="M10.8 7.2 6.2 16.8M13.2 7.2l4.6 9.6" /></svg>
            Map
          </button>
          <PluginPanelButtons onOpen={() => setDrawer(false)} />
          <a className="term-link" href="/_phone/">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none"><path d="M6.5 3.5h3l1.5 4-2 1.500a11 11 0 0 0 6 6l1.5-2 4 1.500v3a2 2 0 0 1-2.200 2A16 16 0 0 1 4.500 5.700a2 2 0 0 1 2-2.200z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" /></svg>
            Phone
          </a>
        </div>
      </aside>

      <main className="main">
        {mapOpen && (
          <React.Suspense fallback={null}>
            <ChatMapOverlay markOf={providerMark} readTick={readTick} say={mapSay} onStart={startInCircle} onView={viewArtifact} goTo={mapGo} onFocus={focusChat} panel={panelOn ? mapPanel : null} onCompose={(circle, name, files) => composeRef.current({ circle, name }, files)} fit={mapFit} viewRef={mapView} at={mapAt} onJump={(from, to, chat) => nav.jump(from, to, chat)} query={search} enter={mapEnter} onMenu={() => setDrawer((d) => !d)} unread={(id, mtime) => isUnread(id, mtime, lastReadRef.current, null)} onRead={(chats) => { for (const c of chats) markRead(c.chat, [{ sessionId: c.chat, title: "", cwd: null, mtime: c.at }]); }}
              onPanel={(id, mtime, name) => { if (parseSub(id)) { composeRef.current({ sub: id }); return; } if (mtime) markRead(id, [{ sessionId: id, title: "", cwd: null, mtime }]); composeRef.current({ chat: id, name }); }} />
          </React.Suspense>
        )}
        {!panelOn && chatView("full")}
      </main>
      {panelOn && mapPanel && (
        <MapComposer chat={"chat" in mapPanel ? mapPanel.chat : null} beside={!!side} onClose={closePanel} onFiles={(files) => { if (!("sub" in mapPanel)) void addFiles(files); }}>
          {"sub" in mapPanel ? subView(mapPanel.sub) : chatView("panel")}
        </MapComposer>
      )}
      {side && (() => {
        const phone = window.matchMedia("(max-width: 820px)").matches, close = () => setSide(null), popped = (ok: boolean) => { if (ok) close(); };
        const content = (mode: "sheet" | "panel") => artifact
          ? <ArtifactViewer artifact={artifact} mode={mode} onClose={close} onOpen={setArtifact} onPopOut={phone ? undefined : () => popped(popOutArtifact(artifact, artifactW))} />
          : browserView ? <BrowserPanel view={{ chat: activeId }} mode={mode} onClose={close} onPopOut={phone ? undefined : () => popped(popOutBrowser({ chat: activeId }, artifactW))} />
          : terminalView && <TerminalPanel view={{ chat: activeId }} mode={mode} titleOf={(id) => convs.find((c) => c.sessionId === id)?.title} onClose={close} onPopOut={phone ? undefined : () => popped(popOutTerminal({ chat: activeId }, artifactW))} />;
        if (phone) return content("sheet");
        return (
          <div className="artifact-panel" style={{ flex: `0 0 ${artifactW}px` }}>
            <div className="artifact-resizer" onPointerDown={onArtifactResizeDown} onPointerMove={onArtifactResizeMove} onPointerUp={onArtifactResizeUp} onPointerCancel={onArtifactResizeUp} title="Drag to resize" aria-label="Resize panel" />
            {content("panel")}
          </div>
        );
      })()}
      {msgMenu && (
        <>
          <div className="ctx-scrim" onClick={() => setMsgMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMsgMenu(null); }} />
          <div className="ctx-menu" style={{ top: Math.min(msgMenu.y, window.innerHeight - 260), left: Math.min(msgMenu.x, window.innerWidth - 180) }}>
            {speaking ? (
              <button onClick={() => { stopReadAloud(); setReading(null); setMsgMenu(null); }}>Stop reading</button>
            ) : (
              <button onClick={() => {
                const t = msgMenu.text, mi = msgMenu.i; setMsgMenu(null);
                setReading({ i: mi, phase: "generating" }); // show the spinner on this message from the tap
                readAloud(t, {
                  useServerTts: voiceAvail && online,
                  voice: ttsVoice || undefined,
                  onStart: () => setReading((r) => (r && r.i === mi ? { i: mi, phase: "playing" } : r)), // first audio -> clear the spinner
                  onEnd: () => setReading((r) => (r && r.i === mi ? null : r)),
                });
              }}>Read aloud</button>
            )}
            <MsgMenuItems readOnly={!!msgMenu.readOnly}
              link={msgMenu.link} code={msgMenu.code}
              onLink={() => { copyText(msgMenu.link!); setMsgMenu(null); }}
              onOpenLink={() => { window.open(msgMenu.link!, "_blank", "noopener"); setMsgMenu(null); }}
              onCode={() => { copyText(msgMenu.code!); setMsgMenu(null); }}
              onText={() => { copyText(msgMenu.text); setMsgMenu(null); }}
              onReference={msgMenu.kind === "user" && !isCopied(msgMenu.i) && (activeStore?.items[msgMenu.i] as { uuid?: string } | undefined)?.uuid ? () => { copyText(`ct-msg:${activeId}/${(activeStore!.items[msgMenu.i] as { uuid: string }).uuid}`); setMsgMenu(null); } : undefined}
              onEdit={canRewind && msgMenu.kind === "user" && !isCopied(msgMenu.i) && !(activeStore?.items[msgMenu.i] as { midTurn?: boolean } | undefined)?.midTurn ? () => startEdit(msgMenu.i, msgMenu.text) : undefined}
              onDelete={canRewind && msgMenu.kind === "user" && !isCopied(msgMenu.i) && activeStore && !(activeStore.items[msgMenu.i] as { midTurn?: boolean } | undefined)?.midTurn && !isFirstTurn(activeStore.items, msgMenu.i) && !busy ? () => void deleteFrom(msgMenu.i) : undefined} />
          </div>
        </>
      )}
      {convMenu && (
        <>
          <div className="ctx-scrim" onClick={() => setConvMenu(null)} onContextMenu={(e) => { e.preventDefault(); setConvMenu(null); }} />
          <div className="ctx-menu" style={{ top: Math.min(convMenu.y, window.innerHeight - 200), left: Math.min(convMenu.x, window.innerWidth - 180) }}>
            <button onClick={() => renameConv(convMenu.id, convMenu.title)}>Rename</button>
            <button onClick={() => { toggleFav(convMenu.id); setConvMenu(null); }}>{convMenu.fav ? "Unfavorite" : "Favorite"}</button>
            <button className="ctx-danger" onClick={() => deleteConv(convMenu.id)}>Delete</button>
          </div>
        </>
      )}
      <VoiceMode bridge={voiceBridge} open={voiceOpen} onClose={() => setVoiceOpen(false)} pendingAsk={pendingAsk} onAnswer={answerAsk} speakFinalOnly={speakFinalOnly} ttsVoice={ttsVoice || undefined} tapToTalk={tapToTalk} />
      <LightboxHost />
    </div>
  );
  return <PluginFrame themeId={theme} convId={activeId} chat={ui} />;
}

// A panel popped out to its own window (popout.tsx).
function PopoutWindow({ kind }: { kind: string }) {
  return kind === "browser" ? <BrowserWindow /> : kind === "terminal" ? <TerminalWindow /> : <ArtifactWindow />;
}
function ArtifactWindow() {
  const { data, set, back } = usePopoutContent<Artifact>("artifact");
  useEffect(() => { document.title = data?.title || "Claude"; }, [data?.title]);
  if (!data) return <div className="popout-empty">Panel content gone</div>;
  return <><ArtifactViewer artifact={data} mode="window" onOpen={set} onBack={back} /><LightboxHost /></>;
}
function BrowserWindow() {
  const { data, back } = usePopoutContent<BrowserView>("browser");
  useEffect(() => { document.title = "Browser"; }, []);
  return <BrowserPanel view={data ?? { chat: null }} mode="window" onBack={back} />;
}
function TerminalWindow() {
  const { data, back } = usePopoutContent<TerminalView>("terminal");
  useEffect(() => { document.title = "Terminal"; }, []);
  return <TerminalPanel view={data ?? { chat: null }} mode="window" onBack={back} />;
}

initPlugins();
const popout = popoutKind();
createRoot(document.getElementById("root")!).render(popout ? <PopoutWindow kind={popout} /> : <App />);
