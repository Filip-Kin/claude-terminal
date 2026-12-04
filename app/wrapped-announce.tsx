// The December prompt to open Claude Wrapped: a centred announcement over a dimmed scrim. It reuses the story's
// intro look (the .wr-fx gradient and blobs, .wr-kicker, .wr-mega, .wr-grad in styles.css); the confetti helper
// is loaded on demand so wrapped-fx.ts stays out of the main bundle.
import React, { useEffect, useRef } from "react";

const FOCUSABLE = "button:not([disabled])";
const COLORS = ["#ffe27a", "#ff2d87", "#7a1fff", "#ff6b3d", "#fff"];
const THEME = { ["--a" as string]: "#ff6b3d", ["--b" as string]: "#7a1fff", ["--c" as string]: "#ff2d87", ["--ink" as string]: "#fff", ["--ac" as string]: "#ffe27a" } as React.CSSProperties;

export function WrappedAnnounce({ year, onOpen, onDismiss, onLater }: { year: number; onOpen: () => void; onDismiss: () => void; onLater: () => void }) {
  const scrim = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const openBtn = useRef<HTMLButtonElement>(null);
  const later = useRef(onLater);
  later.current = onLater;

  useEffect(() => {
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    openBtn.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); later.current(); return; }
      if (e.key !== "Tab" || !card.current) return;
      const els = Array.from(card.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (!els.length) return;
      const first = els[0], last = els[els.length - 1];
      const a = document.activeElement;
      if (!card.current.contains(a)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && a === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && a === last) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKey, true);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const t = setTimeout(() => {
      if (reduced || !scrim.current) return;
      import("./wrapped-fx").then((m) => { if (scrim.current) m.confetti(scrim.current, COLORS, false); }).catch((e) => console.error("[wrapped] confetti not loaded:", e));
    }, 320);
    return () => {
      clearTimeout(t);
      window.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = prevOverflow;
      if (prevFocus && prevFocus.isConnected) prevFocus.focus({ preventScroll: true });
    };
  }, []);

  return (
    <div className="wa-scrim" ref={scrim} onClick={onLater}>
      <div className="wa-card" ref={card} style={THEME} role="dialog" aria-modal="true" aria-label={`Wrapped ${year}`} onClick={(e) => e.stopPropagation()}>
        <div className="wr-fx wa-bg"><i /><i /><i /></div>
        <div className="wa-shine" />
        <div className="wa-body">
          <div className="wr-kicker wa-in" style={{ ["--d" as string]: ".18s" }}>Claude Wrapped</div>
          <div className="wr-mega wr-grad wa-year wa-in" style={{ ["--d" as string]: ".28s" }}>{year}</div>
          <div className="wr-h2 wa-line wa-in" style={{ ["--d" as string]: ".42s" }}>Your year with Claude</div>
        </div>
        <div className="wa-actions wa-in" style={{ ["--d" as string]: ".55s" }}>
          <button className="wa-open" ref={openBtn} onClick={onOpen}><span>Open</span></button>
          <button className="wa-later" onClick={onLater}>Later</button>
        </div>
        <button className="wa-x" onClick={onDismiss} aria-label="Dismiss">×</button>
      </div>
    </div>
  );
}
