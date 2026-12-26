// The update dialog (updates.ts): what changed, shown once to each person.
import React, { useEffect, useRef } from "react";
import type { Item } from "./updates";

export function UpdateDialog({ version, items, onClose }: { version: string; items: Item[]; onClose: () => void }) {
  const card = useRef<HTMLDivElement>(null), done = useRef<HTMLButtonElement>(null), close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    done.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close.current(); return; }
      if (e.key !== "Tab" || !card.current) return;
      const els = [...card.current.querySelectorAll<HTMLElement>("button")], at = els.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      els[(at + (e.shiftKey ? -1 : 1) + els.length) % els.length]?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => { window.removeEventListener("keydown", onKey, true); if (before?.isConnected) before.focus({ preventScroll: true }); };
  }, []);
  return (
    <div className="modal-scrim" onClick={onClose}>
      <div className="modal update-dialog" ref={card} role="dialog" aria-modal="true" aria-label={`What's new in ${version}`} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">What's new in {version}<button className="modal-x" onClick={onClose} aria-label="Close">×</button></div>
        <dl tabIndex={-1}>{items.map((i) => <div key={i.name}><dt>{i.name}</dt><dd>{i.text}</dd></div>)}</dl>
        <div className="handoff-actions"><button className="primary" ref={done} onClick={onClose}>Got it</button></div>
      </div>
    </div>
  );
}
