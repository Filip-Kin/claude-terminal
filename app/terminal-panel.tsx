// The Terminal panel (terminal.ts): a chat's shell, live, to watch and to type into. It stands where an
// artifact stands: beside the chat, a sheet on a phone, or in its own window (popout.tsx).
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { ITheme, Terminal as Xterm } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { BackToPanelButton, PopOutButton, type ArtifactViewerMode } from "./artifacts";

export type TerminalView = { chat: string | null; session?: string };
type Session = { id: string; chat: string | null; command: string; cwd: string };
type Reply = { ticket?: string; session?: string; sessions?: Session[]; error?: string };
const post = async (body: object): Promise<Reply> => {
  try {
    const r = await fetch("/app/api/terminal", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({})) as Reply;
    return r.ok ? d : { error: d.error || `Terminal: HTTP ${r.status}` };
  } catch (e) { console.error("[terminal] request:", e); return { error: "Terminal: offline" }; }
};

// #region ready, icon, card
let ready: Promise<boolean> | null = null;
export function useTerminalReady(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    ready ??= fetch("/app/api/terminal").then((r) => r.json() as Promise<{ ready?: boolean }>).then((d) => !!d.ready).catch(() => { ready = null; return false; });
    void ready.then(setOn);
  }, []);
  return on;
}
export const isTerminalTool = (name: string): boolean => name.startsWith("mcp__terminal__");
export const TerminalIcon = ({ size = 18 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M7 9l3 3-3 3" /><path d="M13 15h4" /></svg>
);
/** Under a run of terminal tools: the way into this chat's shell. */
export function TerminalCard({ command, onOpen }: { command: string; onOpen: () => void }) {
  return (
    <button className="ct-art-card" onClick={onOpen}>
      <span className="ct-art-thumb"><TerminalIcon /></span>
      <span className="ct-art-meta"><span className="ct-art-title">Terminal</span>{command && <span className="ct-art-kind term-card-command">{command}</span>}</span>
      <span className="ct-art-open">Open</span>
    </button>
  );
}
// #endregion

// #region colours: the app's, with an ANSI set that reads on each
const DARK: ITheme = { black: "#3a322c", red: "#e0685f", green: "#8fbf6f", yellow: "#e0b45f", blue: "#7aa6da", magenta: "#c690c9", cyan: "#6fbfbd", white: "#d8d1c9", brightBlack: "#8a8078", brightRed: "#f08b82", brightGreen: "#abd98b", brightYellow: "#f2cd7e", brightBlue: "#9cc0ee", brightMagenta: "#dcaade", brightCyan: "#92d8d6", brightWhite: "#ffffff" };
const LIGHT: ITheme = { black: "#26211d", red: "#b3362b", green: "#3d7a24", yellow: "#8a6100", blue: "#2a5f9e", magenta: "#8a3d8f", cyan: "#0f7270", white: "#857b72", brightBlack: "#6b625a", brightRed: "#c94a3e", brightGreen: "#4c8f30", brightYellow: "#a37500", brightBlue: "#3a74b8", brightMagenta: "#a150a6", brightCyan: "#168886", brightWhite: "#574f47" };
function theme(): ITheme {
  const css = getComputedStyle(document.body), v = (n: string) => css.getPropertyValue(n).trim();
  const light = document.body.classList.contains("theme-light"), accent = v("--accent");
  return { ...(light ? LIGHT : DARK), background: v("--panel"), foreground: v("--text"), cursor: accent, cursorAccent: v("--panel"), selectionBackground: accent + "55", scrollbarSliderBackground: v("--line") + "aa", scrollbarSliderHoverBackground: v("--line"), scrollbarSliderActiveBackground: v("--text-3") };
}
// #endregion

// The shell's programs ask the terminal what it is; tmux has answered already, a second answer would be typed.
function silence(term: Xterm): void {
  const yes = () => true;
  for (const id of [{ final: "c" }, { prefix: ">", final: "c" }, { prefix: "=", final: "c" }, { final: "n" }, { prefix: "?", final: "n" }, { intermediates: "$", final: "p" }, { prefix: "?", intermediates: "$", final: "p" }, { prefix: ">", final: "q" }]) term.parser.registerCsiHandler(id, yes);
  term.parser.registerDcsHandler({ intermediates: "$", final: "q" }, yes);
  for (const n of [4, 10, 11, 12]) term.parser.registerOscHandler(n, (data) => data.includes("?"));
}
function copy(text: string): void {
  if (!text) return;
  const old = () => { const t = document.createElement("textarea"); t.value = text; document.body.appendChild(t); t.select(); document.execCommand("copy"); t.remove(); };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).catch((e) => { console.error("[terminal] copy:", e); old(); });
  else old();
}
const KEYS: { label: string; name: string; seq: string; app?: string }[] = [
  { label: "Esc", name: "Escape", seq: "\x1b" }, { label: "Tab", name: "Tab", seq: "\t" },
  { label: "←", name: "Left", seq: "\x1b[D", app: "\x1bOD" }, { label: "↓", name: "Down", seq: "\x1b[B", app: "\x1bOB" },
  { label: "↑", name: "Up", seq: "\x1b[A", app: "\x1bOA" }, { label: "→", name: "Right", seq: "\x1b[C", app: "\x1bOC" },
];
const folder = (p: string) => p.split("/").filter(Boolean).pop() || "/";

export function TerminalPanel({ view, mode, titleOf, onClose, onPopOut, onBack }: { view: TerminalView; mode: ArtifactViewerMode; titleOf?: (chat: string) => string | undefined; onClose?: () => void; onPopOut?: () => void; onBack?: (() => void) | null }) {
  const box = useRef<HTMLDivElement>(null), root = useRef<HTMLDivElement>(null);
  const xterm = useRef<{ term: Xterm; fit: FitAddon } | null>(null), ws = useRef<WebSocket | null>(null);
  const [loaded, setLoaded] = useState(false), [state, setState] = useState<"starting" | "on" | string>("starting"), [attempt, setAttempt] = useState(0);
  const [sessions, setSessions] = useState<Session[]>([]), [current, setCurrent] = useState<string | null>(null);
  // picked: chosen in the list, or "new"; it holds until the chat changes
  const [picked, setPicked] = useState<{ chat: string | null; session: string } | null>(view.session ? { chat: view.chat, session: view.session } : null);
  const [ctrl, setCtrl] = useState(false), ctrlRef = useRef(false); ctrlRef.current = ctrl;
  const chat = view.chat, want = picked && picked.chat === chat ? picked.session : null;
  const touch = mode === "sheet" || matchMedia("(pointer: coarse)").matches;

  const send = useCallback((m: object) => { if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify(m)); }, []);
  const type = useCallback((d: string) => {
    if (ctrlRef.current && d.length === 1) { d = String.fromCharCode(d.toUpperCase().charCodeAt(0) & 31); ctrlRef.current = false; setCtrl(false); }
    send({ t: "in", d });
  }, [send]);
  const paste = useCallback((text: string) => { if (text) { send({ t: "paste", d: text }); xterm.current?.term.scrollToBottom(); } }, [send]);

  // #region the terminal itself
  useEffect(() => {
    let dead = false, cleanup = () => {};
    void Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]).then(async ([{ Terminal }, { FitAddon }]) => {
      await document.fonts.ready;
      if (dead) return;
      const el = box.current!;
      const term = new Terminal({ fontFamily: getComputedStyle(document.body).getPropertyValue("--mono").trim() || "monospace", fontSize: matchMedia("(max-width: 820px)").matches ? 12 : 13, scrollback: 10_000, cursorBlink: true, theme: theme(), macOptionIsMeta: true, rightClickSelectsWord: true });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(el);
      silence(term);
      xterm.current = { term, fit };
      term.onData(type);
      term.onBinary((d) => send({ t: "in", d }));
      term.onResize(({ cols, rows }) => send({ t: "size", c: cols, r: rows }));
      term.attachCustomKeyEventHandler((e) => {
        if (e.type !== "keydown") return true;
        const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
        if (mod && k === "c" && (e.shiftKey || e.metaKey || term.hasSelection())) { e.preventDefault(); copy(term.getSelection()); if (!e.metaKey) term.clearSelection(); return false; }
        if (mod && k === "v" && (e.shiftKey || e.metaKey)) return false; // the browser pastes
        return true;
      });
      const onPaste = (e: ClipboardEvent) => { e.preventDefault(); e.stopPropagation(); paste(e.clipboardData?.getData("text/plain") ?? ""); };
      // a finger scrolls the history; a full screen program gets arrow keys
      let y = 0, rest = 0;
      const start = (e: TouchEvent) => { y = e.touches[0].clientY; rest = 0; };
      const move = (e: TouchEvent) => {
        e.preventDefault(); e.stopPropagation();
        const line = el.clientHeight / term.rows;
        rest += y - e.touches[0].clientY; y = e.touches[0].clientY;
        const n = Math.trunc(rest / line);
        if (!n) return;
        rest -= n * line;
        if (term.buffer.active.type === "alternate") for (let i = 0; i < Math.abs(n); i++) send({ t: "in", d: n < 0 ? "\x1b[A" : "\x1b[B" });
        else term.scrollLines(n);
      };
      el.addEventListener("paste", onPaste, true);
      el.addEventListener("touchstart", start, { capture: true, passive: true });
      el.addEventListener("touchmove", move, { capture: true, passive: false });
      let frame = 0;
      const sized = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => fit.fit()); });
      sized.observe(el);
      const themed = new MutationObserver(() => { term.options.theme = theme(); });
      themed.observe(document.body, { attributes: true, attributeFilter: ["class"] });
      const dark = matchMedia("(prefers-color-scheme: light)"), recolour = () => setTimeout(() => { term.options.theme = theme(); }, 50);
      dark.addEventListener("change", recolour);
      cleanup = () => { sized.disconnect(); themed.disconnect(); dark.removeEventListener("change", recolour); el.removeEventListener("paste", onPaste, true); el.removeEventListener("touchstart", start, true); el.removeEventListener("touchmove", move, true); term.dispose(); xterm.current = null; };
      fit.fit();
      setLoaded(true);
    }).catch((e) => { console.error("[terminal] not loaded:", e); setState("Terminal not loaded"); });
    return () => { dead = true; cleanup(); };
  }, []);
  // #endregion

  // #region connection
  useEffect(() => {
    if (!loaded) return;
    let dead = false, retry: ReturnType<typeof setTimeout> | undefined, beat: ReturnType<typeof setInterval> | undefined, heard = 0;
    setState("starting");
    const again = () => { if (dead) return; setState("starting"); clearTimeout(retry); retry = setTimeout(() => setAttempt((n) => n + 1), 1500); };
    void (async () => {
      const open = await post(want === "new" ? { op: "new" } : { op: "open", chat, session: want });
      if (dead) return;
      if (open.error === "Terminal: offline") { again(); return; }
      if (!open.ticket || !open.session) { setState(open.error || "Terminal unavailable"); return; }
      setSessions(open.sessions ?? []); setCurrent(open.session);
      const { term, fit } = xterm.current!;
      fit.fit();
      const s = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/app/api/terminal/view?ticket=${open.ticket}&cols=${term.cols}&rows=${term.rows}`);
      s.binaryType = "arraybuffer";
      ws.current = s;
      let first = true;
      s.onmessage = (e) => {
        heard = Date.now();
        if (typeof e.data === "string") return; // the answer to a ping
        term.write(new Uint8Array(e.data as ArrayBuffer));
        if (first) { first = false; setState("on"); if (want === "new") setPicked({ chat, session: open.session! }); if (!touch) term.focus(); }
      };
      s.onclose = (e) => { if (dead || ws.current !== s) return; ws.current = null; clearInterval(beat); if (e.code === 4000) setState("Shell ended"); else again(); };
      // a cut network does not always close the socket
      heard = Date.now();
      beat = setInterval(() => { if (Date.now() - heard > 45_000) { s.onclose = null; s.close(); ws.current = null; clearInterval(beat); again(); } else send({ t: "ping" }); }, 15_000);
    })();
    const offline = () => { const s = ws.current; if (s) { ws.current = null; s.close(); again(); } };
    window.addEventListener("offline", offline);
    return () => { dead = true; clearTimeout(retry); clearInterval(beat); window.removeEventListener("offline", offline); const s = ws.current; ws.current = null; s?.close(); };
    // a choice in the list raises `attempt`; `want` alone does not reconnect
  }, [loaded, attempt, chat]);
  // #endregion

  // #region phone: the keyboard covers the sheet, so the sheet ends above it
  useEffect(() => {
    const vv = window.visualViewport, el = root.current;
    if (mode !== "sheet" || !vv || !el) return;
    const fit = () => { el.style.height = `${vv.height}px`; el.style.top = `${vv.offsetTop}px`; el.style.bottom = "auto"; };
    fit();
    vv.addEventListener("resize", fit); vv.addEventListener("scroll", fit);
    return () => { vv.removeEventListener("resize", fit); vv.removeEventListener("scroll", fit); el.style.height = el.style.top = el.style.bottom = ""; };
  }, [mode]);
  // #endregion

  const label = (s: Session) => {
    const name = s.chat ? (s.chat === chat ? "This chat" : titleOf?.(s.chat) || "Chat") : `Session ${s.id.slice(3)}`;
    return `${name.slice(0, 40)} · ${s.command === "bash" ? folder(s.cwd) : s.command}`;
  };
  const close = async () => {
    if (!current || !window.confirm("End session?")) return;
    const s = ws.current; ws.current = null; s?.close();
    await post({ op: "close", session: current });
    setPicked(null); onClose?.();
  };
  const keep = (e: React.PointerEvent) => e.preventDefault(); // the phone's keyboard stays open
  const press = (seq: string, app?: string) => { const term = xterm.current?.term; type(app && term?.modes.applicationCursorKeysMode ? app : seq); };
  return (
    <div className={"ct-av ct-av-" + mode} ref={root}>
      <div className="ct-av-head">
        <select className="browser-tabs" aria-label="Session" value="" onFocus={() => void fetch("/app/api/terminal").then((r) => r.json() as Promise<Reply>).then((d) => d.sessions && setSessions(d.sessions)).catch((e) => console.error("[terminal] sessions:", e))}
          onChange={(e) => { const id = e.target.value; e.target.value = ""; setPicked({ chat, session: id }); setAttempt((n) => n + 1); }}>
          <option value="" hidden>Sessions</option>
          {sessions.map((s) => <option key={s.id} value={s.id}>{(s.id === current ? "✓ " : "") + label(s)}</option>)}
          <option value="new">New session</option>
        </select>
        <div className="ct-av-title">Terminal</div>
        <div className="ct-av-actions">
          <button className="ct-av-btn" onClick={() => void close()} disabled={state !== "on"}>End session</button>
          {onPopOut && <PopOutButton onClick={onPopOut} />}
          {onBack && <BackToPanelButton onClick={onBack} />}
          {onClose && <button className="ct-av-close" onClick={onClose} title="Close" aria-label="Close"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg></button>}
        </div>
      </div>
      <div className="term-screen" onFocus={() => { const t = xterm.current?.term; if (t) send({ t: "size", c: t.cols, r: t.rows }); }}><div className="term-view" ref={box} /></div>
      {touch && (
        <div className="term-keys" onPointerDown={keep}>
          {KEYS.slice(0, 2).map((k) => <button key={k.name} onClick={() => press(k.seq, k.app)}>{k.label}</button>)}
          <button aria-pressed={ctrl} onClick={() => { setCtrl((v) => !v); xterm.current?.term.focus(); }}>Ctrl</button>
          {KEYS.slice(2).map((k) => <button key={k.name} aria-label={k.name} onClick={() => press(k.seq, k.app)}>{k.label}</button>)}
          <button onClick={() => { const t = xterm.current?.term; if (!t) return; if (t.hasSelection()) return copy(t.getSelection()); const b = t.buffer.active; copy(Array.from({ length: t.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true) ?? "").join("\n").trimEnd()); }}>Copy</button>
          <button onClick={() => { navigator.clipboard?.readText().then(paste).catch((e) => console.error("[terminal] clipboard not read:", e)); }}>Paste</button>
        </div>
      )}
      {state !== "on" && <div className="browser-state" role="status">{state === "starting" ? <><span className="ct-av-spin" />Connecting</> : <>{state}<button className="ct-av-btn" onClick={() => setAttempt((n) => n + 1)}>{state === "Shell ended" ? "New shell" : "Retry"}</button></>}</div>}
    </div>
  );
}
