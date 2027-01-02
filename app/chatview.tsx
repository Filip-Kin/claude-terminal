// The chat view. One component for both places a chat is shown: the page ("full") and the panel beside the
// chat map ("panel", a sheet on a phone). Head, limit bars, connection line, message list, composer and the
// scroll keys are all here or passed in once, so neither place can lack what the other has.
import React, { useEffect, useRef, useState } from "react";
import { GlobeIcon } from "./browser-panel";
import { TerminalIcon } from "./terminal-panel";
import { Expand } from "./map-say";

export type ChatBox = "full" | "panel";

// #region scroll keys
// Where a key was pressed, as seen from one chat view.
export type KeyWhere = {
  box: ChatBox;
  covered: boolean;                   // the chat view is under the map: not on screen
  dialog: boolean;                    // a dialog lies over the chat (one that holds the chat does not count)
  field: "none" | "box" | "other";    // the focused field: the message box, or any other
  text: boolean;                      // the message box holds text
  inside: boolean;                    // focus is in this chat view
  nowhere: boolean;                   // focus is on no element
  pointer: boolean;                   // the pointer is over this chat view
  inList: boolean;                    // focus is in the message list
};
export type KeyPress = { key: string; altKey?: boolean; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean };
export type ScrollAct = "top" | "latest" | "pageUp" | "pageDown" | "up" | "down"; // up/down: the browser scrolls, only the direction is noted

// The rule. Page view: the keys move the thread whatever has focus. Panel: when focus or the pointer is in
// it, or focus is on nothing; otherwise they stay with the map and the sidebar. In both: Home and End stay
// caret keys in a box with text (with Ctrl they jump) and in every other field; a dialog keeps them all.
export function threadKey(k: KeyPress, w: KeyWhere): ScrollAct | null {
  if (w.covered || w.dialog || k.altKey || k.metaKey) return null;
  const paging = k.key === "PageUp" || k.key === "PageDown";
  const ends = k.key === "Home" || k.key === "End";
  const stepping = k.key === "ArrowUp" || k.key === "ArrowDown" || k.key === " ";
  if (!paging && !ends && !stepping) return null;
  if (w.box === "panel" && !w.inside && !w.pointer && !w.nowhere) return null;
  if (stepping) {
    if (w.field !== "none" || (!w.nowhere && !w.inList)) return null;
    return k.key === "ArrowUp" || (k.key === " " && k.shiftKey) ? "up" : "down";
  }
  if (k.shiftKey || (paging && k.ctrlKey)) return null; // selection, and the browser's tab switching
  if (ends && (w.field === "other" || (w.field === "box" && !k.ctrlKey && w.text))) return null;
  if (k.key === "Home") return "top";
  if (k.key === "End") return "latest";
  return k.key === "PageUp" ? "pageUp" : "pageDown";
}

export type ThreadKeys = {
  covered: boolean;
  list: React.RefObject<HTMLElement | null>;
  box: React.RefObject<HTMLTextAreaElement | null>;
  trail: { up(el: HTMLElement): void; down(el: HTMLElement): void };
  toTop: () => void;
  toLatest: () => void;
};

const FIELD = "input, textarea, select, [contenteditable]:not([contenteditable=false])";

function useThreadKeys(root: React.RefObject<HTMLElement | null>, box: ChatBox, keys: ThreadKeys): void {
  const now = useRef(keys);
  now.current = keys;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { covered, list, box: input, trail, toTop, toLatest } = now.current;
      const el = list.current, view = root.current;
      if (!el || !view || e.defaultPrevented) return;
      const t = e.target instanceof HTMLElement ? e.target : null;
      const field = t?.closest(FIELD);
      const act = threadKey(e, {
        box, covered,
        dialog: Array.from(document.querySelectorAll('[role="dialog"], .modal-scrim')).some((n) => !n.contains(view) && n.getClientRects().length > 0),
        field: !field ? "none" : field === input.current ? "box" : "other",
        text: !!input.current?.value,
        inside: !!t && view.contains(t),
        nowhere: t === document.body,
        pointer: view.matches(":hover"),
        inList: !!t && el.contains(t),
      });
      if (!act) return;
      if (act === "up") { trail.up(el); return; }
      if (act === "down") { trail.down(el); return; }
      e.preventDefault();
      if (act === "top") toTop();
      else if (act === "latest") toLatest();
      else {
        const dir = act === "pageUp" ? -1 : 1;
        if (dir < 0) trail.up(el);
        el.scrollBy({ top: dir * el.clientHeight * 0.9 });
        if (dir > 0) trail.down(el);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [box]);
}
// #endregion

// #region head
export type ChatHeadProps = {
  title: string;
  renaming: { draft: string; onDraft: (v: string) => void; onSave: () => void; onCancel: () => void } | null;
  onRename?: () => void;             // absent: a chat not started yet
  browser?: { open: boolean; toggle: () => void };   // absent: no browser here
  terminal?: { open: boolean; toggle: () => void };
  model: string;                     // panel only
  parent?: { title: string; onOpen: () => void }; // panel only: a subagent's chat, under its name
  onMenu: () => void;                // page only: the sidebar
  onFull?: () => void;               // panel only: to the page view
  onClose: () => void;               // panel only
};

function ChatHead({ box, title, renaming, onRename, browser, terminal, model, parent, onMenu, onFull, onClose }: ChatHeadProps & { box: ChatBox }) {
  const panel = box === "panel";
  return (
    <div className={panel ? "mc-head" : "topbar"}>
      {!panel && (
        <button className="icon-btn" onClick={onMenu} aria-label="Menu">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
        </button>
      )}
      {renaming ? (
        <input className="topbar-title-input" autoFocus value={renaming.draft}
          onChange={(e) => renaming.onDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); renaming.onSave(); } else if (e.key === "Escape") { e.preventDefault(); renaming.onCancel(); } }}
          onBlur={renaming.onSave} placeholder="Conversation name" />
      ) : (
        <div className={panel && parent ? "topbar-title mc-sub" : "topbar-title"}>
          <span className={panel ? "tt-text mc-title" : "tt-text"}>{title}</span>
          {panel && parent && <button type="button" className="mc-parent" onClick={parent.onOpen}>{parent.title}</button>}
          {onRename && (
            <button className="rename-btn" onClick={onRename} title="Rename conversation" aria-label="Rename">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
            </button>
          )}
        </div>
      )}
      {panel && <span className="mc-model">{model}</span>}
      {browser && <button className="icon-btn browser-btn" aria-label="Browser" title="Browser" aria-pressed={browser.open} onClick={browser.toggle}><GlobeIcon size={20} /></button>}
      {terminal && <button className={"icon-btn terminal-btn" + (browser ? "" : " first")} aria-label="Terminal" title="Terminal" aria-pressed={terminal.open} onClick={terminal.toggle}><TerminalIcon size={20} /></button>}
      {panel && onFull && <button type="button" className="mc-full" aria-label="Full view" title="Full view" onClick={onFull}><Expand /></button>}
      {panel && <button type="button" className="mc-close" aria-label="Close" title="Close" onClick={onClose}>×</button>}
    </div>
  );
}
// #endregion

// #region history on its way
// What stands where a chat's rows will be, and over rows that are being read again. `since`: when the load
// began (null: none). `failed`: why the last one did not arrive.
export const SLOW_MS = 15_000;
export const loadText = (waited: number): string => (waited < SLOW_MS ? "Loading conversation" : "Loading conversation: over 15 s");

function useWaited(since: number | null): number {
  const [, again] = useState(0);
  useEffect(() => {
    if (since === null) return;
    const left = since + SLOW_MS - Date.now();
    if (left <= 0) return;
    const t = setTimeout(() => again((n) => n + 1), left + 20);
    return () => clearTimeout(t);
  }, [since]);
  return since === null ? 0 : Date.now() - since;
}

export function LoadLine({ since }: { since: number }) {
  return <div className="load-line" role="status">{loadText(useWaited(since))}</div>;
}
export const NoMessages = () => <div className="load-line">No messages</div>;
// A thread with no rows: on its way, failed (LoadStatus says why) or empty.
export function EmptyThread({ since, failed, panelChat, children }: { since: number | null; failed: string; panelChat: boolean; children: React.ReactNode }) {
  if (since !== null) return <LoadLine since={since} />;
  if (failed) return null;
  return panelChat ? <NoMessages /> : <>{children}</>; // the panel hides the new chat's welcome
}
export function LoadStatus({ since, failed, rows }: { since: number | null; failed: string; rows: boolean }) {
  const slow = useWaited(since) >= SLOW_MS;
  if (failed) return <div className="net-banner warn" role="alert">Load failed: {failed}</div>;
  if (since === null || !rows) return null; // no rows: the thread has the line
  return slow ? <LoadLine since={since} /> : <div className="load-bar" aria-label="Loading conversation" />;
}
// #endregion

export type ChatViewProps = {
  box: ChatBox;
  head: ChatHeadProps;
  bars: React.ReactNode;    // plan limits or ration
  status: React.ReactNode;  // loading line, connection line
  thread: React.ReactNode;
  composer: React.ReactNode;
  keys: ThreadKeys;
};

export function ChatView({ box, head, bars, status, thread, composer, keys }: ChatViewProps) {
  const root = useRef<HTMLDivElement>(null);
  useThreadKeys(root, box, keys);
  const top = <ChatHead box={box} {...head} />;
  return (
    <div ref={root} className="chat-view" data-box={box}>
      {box === "panel" ? <>{top}{bars}</> : <>{bars}{top}</>}
      {status}
      {thread}
      {composer}
    </div>
  );
}
