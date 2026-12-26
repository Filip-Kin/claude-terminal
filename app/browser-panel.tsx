// The Browser panel (browser.ts): the browser that the chats use, live, with mouse and keyboard. It stands
// where an artifact stands: beside the chat, a sheet on a phone, or in its own window (popout.tsx).
import React, { useCallback, useEffect, useRef, useState } from "react";
import type RFB from "@novnc/novnc";
import { BackToPanelButton, PopOutButton, type ArtifactViewerMode } from "./artifacts";

const MIN_WIDTH = 520;
export type BrowserView = { chat: string | null };
type Tab = { id: string; title: string; url: string; chat: string | null };
const post = async (body: object): Promise<{ ticket?: string; tabs?: Tab[]; error?: string }> => {
  const r = await fetch("/app/api/browser", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({})) as { ticket?: string; tabs?: Tab[]; error?: string };
  return r.ok ? d : { error: d.error || `Browser: HTTP ${r.status}` };
};

// #region ready: is there a browser on this instance
let ready: Promise<boolean> | null = null;
export function useBrowserReady(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    ready ??= fetch("/app/api/browser").then((r) => r.json() as Promise<{ ready?: boolean }>).then((d) => !!d.ready).catch(() => { ready = null; return false; });
    void ready.then(setOn);
  }, []);
  return on;
}
export const isBrowserTool = (name: string): boolean => name.startsWith("mcp__browser__");
export const GlobeIcon = ({ size = 18 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M3 12h18" /><path d="M12 3c2.6 2.7 3.8 5.7 3.8 9s-1.2 6.3-3.8 9c-2.6-2.7-3.8-5.7-3.8-9S9.4 5.7 12 3z" /></svg>
);
/** Under a run of browser tools: the way into the live view, on this chat's tab. */
export function BrowserCard({ page, onOpen }: { page: string; onOpen: () => void }) {
  return (
    <button className="ct-art-card" onClick={onOpen}>
      <span className="ct-art-thumb"><GlobeIcon /></span>
      <span className="ct-art-meta"><span className="ct-art-title">Browser</span>{page && <span className="ct-art-kind">{page}</span>}</span>
      <span className="ct-art-open">Open</span>
    </button>
  );
}
// #endregion

// #region keys and clipboard
const CTRL = 0xffe3, KEYS: Record<string, number> = { Backspace: 0xff08, Enter: 0xff0d, Tab: 0xff09, Escape: 0xff1b };
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const keysym = (ch: string): number => { const c = ch.codePointAt(0)!; return ch === "\n" ? KEYS.Enter : (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) ? c : 0x1000000 | c; };
const tap = (rfb: RFB, sym: number) => { rfb.sendKey(sym, null, true); rfb.sendKey(sym, null, false); };
const chord = (rfb: RFB, key: string) => { rfb.sendKey(CTRL, null, true); tap(rfb, keysym(key)); rfb.sendKey(CTRL, null, false); };

class Clipboard {
  private waiting: ((t: string) => void) | null = null;
  last = "";
  constructor(private rfb: RFB) {}
  paste(text: string): void { if (!text) return; this.last = text; this.rfb.clipboardPasteFrom(text); chord(this.rfb, "v"); }
  /** The page copied something. */
  arrived(text: string): void {
    this.last = text;
    if (this.waiting) { this.waiting(text); this.waiting = null; }
    else void navigator.clipboard?.writeText(text).catch(() => { /* a copy by mouse, in a browser that wants a key press: the Copy button has it */ });
  }
  /** Asked for by a key or a button: the write starts now, while the browser allows it, and the text follows. */
  copy(key: "c" | "x"): void {
    const text = new Promise<string>((ok, no) => { this.waiting = ok; setTimeout(() => no(new Error("nothing copied")), 2000); });
    text.catch(() => { this.waiting = null; });
    const direct = () => void text.then((t) => navigator.clipboard?.writeText(t)).catch(() => { /* nothing was selected */ });
    if (navigator.clipboard && "write" in navigator.clipboard && typeof ClipboardItem !== "undefined") {
      try { navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]).catch(() => { /* nothing was selected */ }); } catch { direct(); }
    } else direct();
    chord(this.rfb, key);
  }
}
// #endregion

export function BrowserPanel({ view, mode, onClose, onPopOut, onBack }: { view: BrowserView; mode: ArtifactViewerMode; onClose?: () => void; onPopOut?: () => void; onBack?: (() => void) | null }) {
  const box = useRef<HTMLDivElement>(null), screen = useRef<HTMLDivElement>(null), rfb = useRef<RFB | null>(null), clip = useRef<Clipboard | null>(null), typing = useRef<HTMLTextAreaElement>(null);
  const [state, setState] = useState<"starting" | "on" | string>("starting"), [tabs, setTabs] = useState<Tab[]>([]), [attempt, setAttempt] = useState(0);
  const touch = mode === "sheet" || matchMedia("(pointer: coarse)").matches;
  const chat = view.chat;

  // #region connection
  useEffect(() => {
    let dead = false, retry: ReturnType<typeof setTimeout> | undefined;
    setState("starting");
    void (async () => {
      const [{ default: Rfb }, open] = await Promise.all([import("@novnc/novnc"), post({ op: "open", chat })]).catch((e: Error) => [{ default: null }, { error: `Browser: ${e.message}` } as Awaited<ReturnType<typeof post>>] as const);
      if (dead) return;
      if (!Rfb || !open.ticket) { setState(open.error || "Browser unavailable"); return; }
      setTabs(open.tabs ?? []);
      // The browser's window has a smallest width. A narrower panel asks once for a screen of that width in its own
      // proportions, then shows it scaled down.
      const el = screen.current!, w = box.current!.clientWidth, h = box.current!.clientHeight, narrow = w < MIN_WIDTH;
      if (narrow) { el.style.width = `${MIN_WIDTH}px`; el.style.height = `${Math.round((h * MIN_WIDTH) / w)}px`; }
      const r = new Rfb(el, `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/app/api/browser/view?ticket=${open.ticket}`, { shared: true });
      r.scaleViewport = true; r.resizeSession = true; r.background = "transparent"; r.qualityLevel = 8; r.compressionLevel = 2;
      const c = new Clipboard(r);
      rfb.current = r; clip.current = c;
      const fit = (tries: number) => {
        if (dead) return;
        if (tries && el.querySelector("canvas")?.width !== MIN_WIDTH) { setTimeout(() => fit(tries - 1), 100); return; }
        r.resizeSession = false; el.style.width = el.style.height = ""; setState("on");
      };
      r.addEventListener("connect", () => { if (narrow) fit(25); else setState("on"); if (!touch) r.focus({ preventScroll: true }); });
      r.addEventListener("clipboard", (e) => c.arrived((e as CustomEvent<{ text: string }>).detail.text));
      r.addEventListener("disconnect", () => { if (!dead) { setState("starting"); retry = setTimeout(() => setAttempt((n) => n + 1), 1500); } });
    })();
    return () => { dead = true; clearTimeout(retry); rfb.current?.disconnect(); rfb.current = null; clip.current = null; };
  }, [attempt]);
  const shown = useRef(chat);
  useEffect(() => { if (shown.current === chat) return; shown.current = chat; void post({ op: "show", chat }).then((d) => d.tabs && setTabs(d.tabs)); }, [chat]);
  useEffect(() => {
    if (state !== "on") return;
    const t = setInterval(() => void fetch("/app/api/browser").then((r) => r.json() as Promise<{ tabs?: Tab[] }>).then((d) => setTabs(d.tabs ?? [])).catch(() => { /* offline: the connection says so */ }), 3000);
    return () => clearInterval(t);
  }, [state]);
  // #endregion

  // #region keys: copy and paste use this computer's clipboard, and Cmd works as Ctrl
  useEffect(() => {
    const el = screen.current!;
    const here = (e: Event) => e.target instanceof Node && el.contains(e.target);
    const down = (e: KeyboardEvent) => {
      const r = rfb.current;
      if (!r || !here(e)) return;
      const k = e.key.toLowerCase(), mod = isMac ? e.metaKey : e.ctrlKey;
      if (isMac && e.key === "Meta") { e.stopPropagation(); return; }
      if (!mod || e.altKey) return;
      if (k === "v") { e.stopPropagation(); if (!isMac) r.sendKey(CTRL, null, false); return; } // the page's paste event follows
      if ((k === "c" || k === "x") && !e.shiftKey) { e.stopPropagation(); e.preventDefault(); clip.current?.copy(k); return; }
      if (isMac && e.key.length === 1) { e.stopPropagation(); e.preventDefault(); chord(r, k); }
    };
    const up = (e: KeyboardEvent) => { if (here(e) && isMac && (e.key === "Meta" || e.metaKey)) e.stopPropagation(); };
    const paste = (e: ClipboardEvent) => {
      if (!here(e) && document.activeElement !== el.querySelector("canvas")) return;
      const text = e.clipboardData?.getData("text/plain");
      if (text) { e.preventDefault(); clip.current?.paste(text); }
    };
    window.addEventListener("keydown", down, true); window.addEventListener("keyup", up, true); document.addEventListener("paste", paste, true);
    return () => { window.removeEventListener("keydown", down, true); window.removeEventListener("keyup", up, true); document.removeEventListener("paste", paste, true); };
  }, []);
  const pasteButton = useCallback(() => { navigator.clipboard?.readText().then((t) => clip.current?.paste(t)).catch((e) => console.error("[browser] clipboard not read:", e)); }, []);
  // A phone's keyboard writes into a field; what it writes goes on as keys.
  const typed = (e: React.FormEvent<HTMLTextAreaElement>) => {
    const r = rfb.current, n = e.nativeEvent as InputEvent, el = e.currentTarget;
    if (r) {
      if (n.inputType.startsWith("delete")) tap(r, KEYS.Backspace);
      else if (n.inputType === "insertLineBreak") tap(r, KEYS.Enter);
      else if (n.inputType === "insertFromPaste") clip.current?.paste(el.value.slice(1));
      else if (!n.isComposing) for (const ch of n.data ?? "") tap(r, keysym(ch));
    }
    if (!n.isComposing) { el.value = " "; el.setSelectionRange(1, 1); } // one character stays, so that delete has something to delete
  };
  // #endregion

  const mine = tabs.filter((t) => t.chat === chat && chat), others = tabs.filter((t) => !mine.includes(t));
  const name = (t: Tab) => (t.title && t.title !== "about:blank" ? t.title : t.url === "about:blank" ? "New tab" : t.url).slice(0, 60);
  return (
    <div className={"ct-av ct-av-" + mode}>
      <div className="ct-av-head">
        <select className="browser-tabs" aria-label="Tab" value="" onChange={(e) => { const id = e.target.value; e.target.value = ""; void post({ op: "show", chat, tab: id }).then(() => rfb.current?.focus({ preventScroll: true })); }}>
          <option value="" hidden>{`Tabs (${tabs.length})`}</option>
          {mine.length > 0 && <optgroup label="This chat">{mine.map((t) => <option key={t.id} value={t.id}>{name(t)}</option>)}</optgroup>}
          {others.length > 0 && <optgroup label={mine.length ? "Other" : "Tabs"}>{others.map((t) => <option key={t.id} value={t.id}>{name(t)}</option>)}</optgroup>}
        </select>
        <div className="ct-av-title">Browser</div>
        <div className="ct-av-actions">
          {touch && <button className="ct-av-btn" onClick={() => typing.current?.focus()}>Keyboard</button>}
          {touch && <button className="ct-av-btn" onClick={() => clip.current?.copy("c")}>Copy</button>}
          {touch && <button className="ct-av-btn" onClick={pasteButton}>Paste</button>}
          {onPopOut && <PopOutButton onClick={onPopOut} />}
          {onBack && <BackToPanelButton onClick={onBack} />}
          {onClose && <button className="ct-av-close" onClick={onClose} title="Close" aria-label="Close"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg></button>}
        </div>
      </div>
      <div className="browser-screen" ref={box}><div className="browser-view" ref={screen} /></div>
      {touch && <textarea className="browser-typing" ref={typing} defaultValue=" " onInput={typed} onCompositionEnd={(e) => { const r = rfb.current; if (r) for (const ch of e.data) tap(r, keysym(ch)); e.currentTarget.value = " "; }} autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-label="Keyboard input" />}
      {state !== "on" && <div className="browser-state" role="status">{state === "starting" ? <><span className="ct-av-spin" />Starting</> : <>{state}<button className="ct-av-btn" onClick={() => setAttempt((n) => n + 1)}>Retry</button></>}</div>}
    </div>
  );
}
