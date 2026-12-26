// Keys and clipboard of a VNC view: the Browser panel (browser-panel.tsx) and the page of the browser-desk
// container (desk.ts). Copy and paste use this computer's clipboard, whole Unicode, and on a Mac Cmd works as
// Ctrl. The server must be TigerVNC's: x11vnc's clipboard has no letters beyond Latin-1.
import type RFB from "@novnc/novnc";

const CTRL = 0xffe3;
export const KEYS: Record<string, number> = { Backspace: 0xff08, Enter: 0xff0d, Tab: 0xff09, Escape: 0xff1b };
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
export const keysym = (ch: string): number => { const c = ch.codePointAt(0)!; return ch === "\n" ? KEYS.Enter : (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) ? c : 0x1000000 | c; };
export const tap = (rfb: RFB, sym: number) => { rfb.sendKey(sym, null, true); rfb.sendKey(sym, null, false); };
const chord = (rfb: RFB, key: string) => { rfb.sendKey(CTRL, null, true); tap(rfb, keysym(key)); rfb.sendKey(CTRL, null, false); };

export class Clipboard {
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

/** Takes the copy, cut and paste keys before noVNC does. Returns the way to undo it. */
export function attachKeys(el: HTMLElement, getRfb: () => RFB | null, getClip: () => Clipboard | null): () => void {
  const here = (e: Event) => e.target instanceof Node && el.contains(e.target);
  const down = (e: KeyboardEvent) => {
    const r = getRfb();
    if (!r || !here(e)) return;
    const k = e.key.toLowerCase(), mod = isMac ? e.metaKey : e.ctrlKey;
    if (isMac && e.key === "Meta") { e.stopPropagation(); return; }
    if (!mod || e.altKey) return;
    if (k === "v") { e.stopPropagation(); if (!isMac) r.sendKey(CTRL, null, false); return; } // the page's paste event follows
    if ((k === "c" || k === "x") && !e.shiftKey) { e.stopPropagation(); e.preventDefault(); getClip()?.copy(k); return; }
    if (isMac && e.key.length === 1) { e.stopPropagation(); e.preventDefault(); chord(r, k); }
  };
  const up = (e: KeyboardEvent) => { if (here(e) && isMac && (e.key === "Meta" || e.metaKey)) e.stopPropagation(); };
  const paste = (e: ClipboardEvent) => {
    if (!here(e) && document.activeElement !== el.querySelector("canvas")) return;
    const text = e.clipboardData?.getData("text/plain");
    if (text) { e.preventDefault(); getClip()?.paste(text); }
  };
  window.addEventListener("keydown", down, true); window.addEventListener("keyup", up, true); document.addEventListener("paste", paste, true);
  return () => { window.removeEventListener("keydown", down, true); window.removeEventListener("keyup", up, true); document.removeEventListener("paste", paste, true); };
}
