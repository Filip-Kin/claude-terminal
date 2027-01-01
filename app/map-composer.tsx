// The full composer over the chat map: a panel docked at the right, on a phone a sheet at the bottom. It
// holds no message of its own. What is in it is the chat view's message list and box (main.tsx), so it
// sends, attaches, queues and stops exactly as the chat view does.
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Expand } from "./map-say";
import { panelWidth, readWidth, WIDTH_KEY } from "./map-width";

export type PanelAt = { chat: string; name?: string } | { circle: string; name: string }; // a chat (name: until the list has its title), or a new one in a project

const PHONE = "(max-width: 820px)"; // as in styles.css
const SHEET = 0.72; // of the screen; with the keyboard up the sheet takes all that is left

// Where the sheet stands on what the on-screen keyboard leaves of the screen.
export function sheetBox(screen: number, seen: { height: number; offsetTop: number }): { top: number; height: number; full: boolean } {
  const full = seen.height < screen * 0.8, height = Math.round(full ? seen.height : seen.height * SHEET);
  return { top: Math.round(seen.offsetTop + seen.height - height), height, full };
}

// How far the map moves (in screen pixels) so that `item` shows inside `box`; its top wins over its foot.
export function panToSee(item: { left: number; top: number; right: number; bottom: number }, box: { left: number; top: number; right: number; bottom: number }): { x: number; y: number } {
  const along = (a: number, b: number, from: number, to: number) => (b - a > to - from || a < from ? a - from : b > to ? b - to : 0);
  return { x: along(item.left, item.right, box.left, box.right), y: along(item.top, item.bottom, box.top, box.bottom) };
}

type Props = { title: string; model: string; chat: string | null; onClose: () => void; onFull?: () => void; /* to the chat view */ onFiles: (files: File[]) => void; children: React.ReactNode };
export function MapComposer({ title, model, chat, onClose, onFull, onFiles, children }: Props) {
  const root = useRef<HTMLElement>(null);
  const [dragged, setDragged] = useState(() => readWidth(globalThis.localStorage?.getItem(WIDTH_KEY) ?? null));
  const [screen, setScreen] = useState(() => globalThis.window?.innerWidth ?? 1440);
  useEffect(() => {
    const on = () => setScreen(window.innerWidth);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const width = panelWidth(dragged, screen);
  const grip = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    setDragged(panelWidth(window.innerWidth - e.clientX, window.innerWidth));
  };
  useEffect(() => { if (dragged) localStorage.setItem(WIDTH_KEY, String(dragged)); }, [dragged]);
  // the toasts keep clear of it (styles.css), by where it stands
  useLayoutEffect(() => {
    const el = root.current, page = document.documentElement, seen = window.visualViewport, narrow = window.matchMedia(PHONE);
    if (!el) return;
    const fit = () => {
      if (!narrow.matches) {
        el.style.top = el.style.height = "";
        page.setAttribute("data-mc", "side");
        page.style.setProperty("--mc-w", `${el.offsetWidth}px`);
        return;
      }
      const at = sheetBox(window.innerHeight, seen ?? { height: window.innerHeight, offsetTop: 0 });
      el.style.top = `${at.top}px`; el.style.height = `${at.height}px`;
      page.setAttribute("data-mc", at.full ? "full" : "sheet");
      page.style.setProperty("--mc-top", `${at.top}px`);
    };
    fit();
    const sized = new ResizeObserver(fit); // dragged wider or narrower
    sized.observe(el);
    seen?.addEventListener("resize", fit); seen?.addEventListener("scroll", fit); window.addEventListener("resize", fit);
    return () => {
      sized.disconnect();
      seen?.removeEventListener("resize", fit); seen?.removeEventListener("scroll", fit); window.removeEventListener("resize", fit);
      page.removeAttribute("data-mc"); page.style.removeProperty("--mc-w"); page.style.removeProperty("--mc-top");
    };
  }, []);
  // a desktop types at once; a phone keeps its keyboard down until the box is tapped
  useEffect(() => {
    if (window.matchMedia("(pointer: coarse)").matches) return;
    if (document.activeElement?.matches("input, textarea")) return; // one is written in: its caret stays
    const box = root.current?.querySelector("textarea");
    box?.focus();
    box?.setSelectionRange(box.value.length, box.value.length);
  }, [chat]);
  // Escape closes what lies over the panel first, and never reaches the map's own Escape
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('.model-menu, .ctx-menu, .modal-scrim, .nt-tray, [role="dialog"]:not(.mc-panel)')) return; // its own Escape
      e.stopPropagation();
      close.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const files = (e: React.DragEvent) => Array.from(e.dataTransfer?.types || []).includes("Files");
  return (
    <aside ref={root} className="mc-panel" role="dialog" aria-label="Composer" style={{ flexBasis: width }} onTouchStart={(e) => e.stopPropagation()}
      onDragOver={(e) => { if (files(e)) e.preventDefault(); }}
      onDrop={(e) => { if (e.defaultPrevented || !files(e)) return; e.preventDefault(); onFiles(Array.from(e.dataTransfer.files)); }}>
      <div className="mc-grip" role="separator" aria-orientation="vertical" aria-label="Panel width"
        onPointerDown={(e) => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }} onPointerMove={grip} />
      <div className="mc-head">
        <span className="mc-title">{title}</span>
        <span className="mc-model">{model}</span>
        {onFull && <button type="button" className="mc-full" aria-label="Full view" title="Full view" onClick={onFull}><Expand /></button>}
        <button type="button" className="mc-close" aria-label="Close" title="Close" onClick={onClose}>×</button>
      </div>
      {children}
      {/* the chat written to stays marked on the map */}
      {chat && <style>{`.cm-slot:has([data-chat="${CSS.escape(chat)}"]) .cm-frame { outline: 2px solid var(--accent); outline-offset: 3px; }`}</style>}
    </aside>
  );
}

// Files dragged over the map: a drop on a chat window opens that chat's composer with them; anywhere else
// on the map it does nothing (the browser would leave the page for the file).
export function useMapDrop(on: boolean, drop: (chat: string, files: File[]) => void): void {
  const to = useRef(drop);
  to.current = drop;
  useEffect(() => {
    if (!on) return;
    let lit: Element | null = null;
    const light = (el: Element | null) => { if (el === lit) return; lit?.classList.remove("mc-over"); el?.classList.add("mc-over"); lit = el; };
    const under = (e: DragEvent) => {
      const t = e.target instanceof Element ? e.target : null;
      if (!t?.closest(".cm-root") || t.closest(".cm-composer") || !Array.from(e.dataTransfer?.types || []).includes("Files")) return null;
      const slot = t.closest(".cm-slot"), chat = slot?.querySelector("[data-chat]")?.getAttribute("data-chat") ?? null;
      return { slot: chat ? slot : null, chat };
    };
    const over = (e: DragEvent) => {
      const at = under(e);
      light(at?.slot ?? null);
      if (!at) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = at.chat ? "copy" : "none";
    };
    const dropped = (e: DragEvent) => {
      const at = under(e);
      light(null);
      if (!at) return;
      e.preventDefault();
      const files = Array.from(e.dataTransfer?.files || []);
      if (at.chat && files.length) to.current(at.chat, files);
    };
    const left = (e: DragEvent) => { if (!e.relatedTarget) light(null); };
    document.addEventListener("dragover", over);
    document.addEventListener("drop", dropped);
    document.addEventListener("dragleave", left);
    return () => { light(null); document.removeEventListener("dragover", over); document.removeEventListener("drop", dropped); document.removeEventListener("dragleave", left); };
  }, [on]);
}
