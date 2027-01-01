// Notices on screen: the toasts, the tray in the sidebar header, the finish bell and the push kinds in
// Settings. The state is in notices.ts.
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { clearTray, FINISH_MS, hideToast, LABEL, seeNotices, seeOpen, setOpenChat, setPush, toasts, toggleWatch, unseen, useNoticeStore, useWatched, type Held, type PushPrefs } from "./notices.ts";

export { toggleWatch, useWatched }; // for the map
const SHOWN = 3;
const Bell = ({ on, size = 14 }: { on?: boolean; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.7 21a2 2 0 0 1-3.4 0" />
  </svg>
);
const LABEL_BELL = "Finish notice";

// `place`: a sidebar row, or the chat's top bar.
export function WatchBell({ id, place = "row" }: { id: string; place?: "row" | "top" }) {
  const on = useWatched().has(id);
  return (
    <button className={(place === "top" ? "icon-btn nt-bell-top" : "nt-bell") + (on ? " on" : "")} aria-label={LABEL_BELL} title={LABEL_BELL} aria-pressed={on}
      onClick={(e) => { e.stopPropagation(); toggleWatch(id); }}>
      <Bell on={on} size={place === "top" ? 19 : 14} />
    </button>
  );
}
export function WatchMenuItem({ id, onDone }: { id: string; onDone: () => void }) {
  const on = useWatched().has(id);
  return <button aria-pressed={on} onClick={() => { toggleWatch(id); onDone(); }}>{LABEL_BELL}{on ? " ✓" : ""}</button>;
}

const clock = (at: number) => new Date(at).toLocaleString(undefined, { ...(Date.now() - at < 20 * 3600_000 ? {} : { month: "short", day: "numeric" }), hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const line = (n: Held) => [n.kind === "notice" ? n.head : "", n.text].filter(Boolean).join(": ");
function Body({ n }: { n: Held }) {
  return (
    <span className="nt-body">
      <span className="nt-top"><span className={"nt-kind k-" + n.kind + (n.urgent ? " urgent" : "")}>{n.urgent ? "Urgent" : LABEL[n.kind]}</span><time dateTime={new Date(n.at).toISOString()}>{clock(n.at)}</time></span>
      <span className="nt-title">{n.chatTitle}</span>
      {line(n) && <span className="nt-line">{line(n)}</span>}
    </span>
  );
}

function Toast({ n, onOpen }: { n: Held; onOpen: (chat: string) => void }) {
  // A finish leaves by itself, counted only while the page is in view. Everything else waits for the person.
  useEffect(() => {
    if (n.kind !== "finished") return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const arm = () => { clearTimeout(t); if (document.visibilityState === "visible") t = setTimeout(() => hideToast(n.id), FINISH_MS); };
    arm();
    document.addEventListener("visibilitychange", arm);
    return () => { clearTimeout(t); document.removeEventListener("visibilitychange", arm); };
  }, [n.id, n.kind]);
  return (
    <div className={"nt-toast k-" + n.kind} role="status">
      <button className="nt-open" onClick={() => { seeNotices([n.id]); onOpen(n.chat); }}><Body n={n} /></button>
      <button className="nt-x" aria-label="Dismiss" title="Dismiss" onClick={() => seeNotices([n.id])}>×</button>
    </div>
  );
}

// `open`: the chat on screen, null when none is.
export function NoticeToasts({ open, onOpen }: { open: string | null; onOpen: (chat: string) => void }) {
  const { tray, error } = useNoticeStore();
  useEffect(() => { setOpenChat(open); }, [open]);
  useEffect(() => {
    window.addEventListener("focus", seeOpen);
    document.addEventListener("visibilitychange", seeOpen);
    return () => { window.removeEventListener("focus", seeOpen); document.removeEventListener("visibilitychange", seeOpen); };
  }, []);
  const [all, setAll] = useState(false);
  const list = toasts(tray);
  useEffect(() => { if (list.length <= SHOWN) setAll(false); }, [list.length]);
  // The stack hangs at the top right and ends above the composer. Where it starts depends on what is there:
  // the top bar (banners above push it down), or the map's layer pills.
  const stack = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const place = () => {
      const el = stack.current, map = document.querySelector(".cm-root");
      if (!el) return;
      // a panel over the page keeps its header, and the close button in it, clear
      const heads = [...document.querySelectorAll(".sv-head, .ct-av-head, .plugin-dock-head")].map((h) => h.getBoundingClientRect().bottom);
      const above = Math.max(document.querySelector(map ? ".cm-layers" : ".topbar")?.getBoundingClientRect().bottom ?? 0, ...heads);
      const below = document.querySelector(map ? ".cm-composer" : ".composer-wrap")?.getBoundingClientRect().top ?? window.innerHeight;
      if (!above) return;
      el.style.setProperty("--nt-top", `${above + 8}px`);
      el.style.setProperty("--nt-room", `${(below > above ? below : window.innerHeight) - above - 16}px`);
    };
    place();
    const later = setTimeout(place, 600); // the map loads after the switch to it
    window.addEventListener("resize", place);
    return () => { clearTimeout(later); window.removeEventListener("resize", place); };
  });
  if (!list.length && !error) return null;
  const shown = all ? list : list.slice(0, SHOWN);
  return (
    <div className="nt-stack" ref={stack}>
      {error && <div className="nt-error" role="alert">{error}</div>}
      {shown.map((n) => <Toast key={n.id} n={n} onOpen={onOpen} />)}
      {list.length > shown.length && <button className="nt-more" onClick={() => setAll(true)}>+{list.length - shown.length}</button>}
    </div>
  );
}

export function NoticeTray({ onOpen }: { onOpen: (chat: string) => void }) {
  const { tray } = useNoticeStore();
  const [open, setOpen] = useState(false);
  const count = unseen(tray);
  // Looking at the list is seeing what is in it.
  useEffect(() => { if (open && count) seeNotices(tray.list.filter((n) => !n.seen).map((n) => n.id)); }, [open, count, tray]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  return (
    <>
      <button className="sb-gear nt-tray-btn" aria-label="Notices" title="Notices" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Bell size={17} />
        {count > 0 && <span className="nt-count">{count > 99 ? "99+" : count}</span>}
      </button>
      {open && createPortal(
        <>
          <div className="ctx-scrim" onClick={() => setOpen(false)} />
          <div className="nt-tray" role="dialog" aria-label="Notices">
            <div className="nt-tray-head"><span>Notices</span>{tray.list.length > 0 && <button onClick={clearTray}>Clear</button>}</div>
            <div className="nt-tray-list">
              {tray.list.length === 0 && <div className="nt-empty">No notices</div>}
              {tray.list.map((n) => <button key={n.id} className="nt-row" onClick={() => { setOpen(false); onOpen(n.chat); }}><Body n={n} /></button>)}
            </div>
          </div>
        </>, document.body)}
    </>
  );
}

const KINDS: [keyof PushPrefs, string][] = [["question", "Question pushes"], ["notice", "Notice pushes"], ["finished", "Finished pushes"], ["working", "Working pushes"]];
export function PushKinds() {
  const { push } = useNoticeStore();
  if (!push) return null;
  return (
    <>
      {KINDS.map(([k, label]) => (
        <label className="settings-row" key={k}>
          <span className="settings-row-main"><span className="settings-row-title">{label}</span></span>
          <button type="button" role="switch" aria-checked={push[k]} aria-label={label} className={"toggle" + (push[k] ? " on" : "")} onClick={() => setPush({ [k]: !push[k] })}><span className="knob" /></button>
        </label>
      ))}
    </>
  );
}
