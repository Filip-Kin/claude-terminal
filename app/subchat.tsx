// A subagent in the panel beside the map: the chat view (chatview.tsx) over its transcript. It takes no
// message from the person, so where a chat has its box there is one line: running, or when it ended.
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChatView, LoadLine, NoMessages, type ChatViewProps } from "./chatview";
import { parseSub } from "./map-focus";
import { readTimed } from "./read-timed";
import { preload } from "./preload";
import { POLL_MS, STATUS_EVERY, statusLine, statusOf, takeBody, type SubBody, type SubStatus } from "./sub-transcript";
import { fromBottom, useTrail } from "./trail";

const FIRST = 60, STEP = 30; // rows mounted at first, and per scroll up (as in the chat's thread)

// #region the transcript
type Read<T> = { items: T[]; model: string; label: string; since: number; status: SubStatus | null; loaded: boolean; failed: string };
const empty = <T,>(): Read<T> => ({ items: [], model: "", label: "", since: 0, status: null, loaded: false, failed: "" });
const kept = new Map<string, Read<never>>(); // a panel put away for a file viewer comes back as it was

// `gone`: there is no such transcript (a link or a Back to one that was removed).
function useSubTranscript<T>(sub: string, fold: (events: unknown[], from?: T[]) => T[], gone: () => void): Read<T> {
  const [read, setRead] = useState<Read<T>>(() => (kept.get(sub) as Read<T> | undefined) ?? empty<T>());
  const now = useRef(read), away = useRef(gone);
  away.current = gone;
  useEffect(() => {
    const { chat, key } = parseSub(sub)!, q = `id=${encodeURIComponent(chat)}`;
    let live = true, timer: ReturnType<typeof setTimeout> | undefined, polls = 0;
    const put = (next: Read<T>) => { now.current = next; kept.set(sub, next as Read<never>); setRead(next); };
    const ask = async () => {
      let over = false;
      try {
        if (!document.hidden) {
          // the status first: what was written before an end is then in the transcript read after it
          const ran = now.current.status?.state === "running";
          let status = now.current.status;
          if (!status || (ran && polls % STATUS_EVERY === 0)) {
            const list = await readTimed(`/app/api/spawned?${q}`, async (res) => (res.ok ? { body: (await res.json()) as unknown } : null));
            if (list) status = statusOf(list.body, key) ?? { state: "ended" };
          }
          polls++;
          const since = now.current.since;
          const r = await readTimed(`/app/api/spawned/transcript?${q}&key=${encodeURIComponent(key)}${since ? `&since=${since}` : ""}`,
            async (res) => ({ ok: res.ok, status: res.status, body: (await res.json().catch(() => null)) as (SubBody & { error?: string }) | null }));
          if (!live) return;
          if (r.status === 404 || r.status === 400) { kept.delete(sub); away.current(); return; }
          const body = r.body;
          if (!r.ok || !body) throw new Error(body?.error || `HTTP ${r.status}`);
          if (!body.bytes && !body.delta && (body.events[0] as { t?: string } | undefined)?.t === "error") { kept.delete(sub); away.current(); return; }
          const { fresh, model, since: next } = takeBody(body), had = body.delta ? now.current.items : [];
          const items = body.delta && !fresh.length ? had : fold(fresh, had);
          put({ items, model: model || now.current.model, label: body.label, since: next, status, loaded: true, failed: "" });
          over = !!status && status.state !== "running";
        }
      } catch (e) {
        console.error("[subagent] transcript not read:", e);
        if (live) put({ ...now.current, failed: `Transcript not read: ${(e as Error).message}` });
      }
      if (live && !over) timer = setTimeout(() => void ask(), POLL_MS);
    };
    void ask();
    return () => { live = false; clearTimeout(timer); };
  }, [sub]);
  return read;
}
// #endregion

// #region the view's parts
// What the chat view is handed for a subagent: no rename, browser, terminal, full view or composer.
export function subViewProps(p: {
  title: string; model: string; parent: { title: string; onOpen: () => void }; onClose: () => void;
  bars: React.ReactNode; status: React.ReactNode; thread: React.ReactNode; line: string; jump: (() => void) | null; keys: ChatViewProps["keys"];
}): ChatViewProps {
  return {
    box: "panel",
    head: { title: p.title, renaming: null, model: p.model, parent: p.parent, onMenu: () => {}, onClose: p.onClose },
    bars: p.bars, status: p.status, thread: p.thread, keys: p.keys,
    composer: (
      <div className="composer-wrap sub-foot">
        {p.jump && (
          <button className="jump-latest" onClick={p.jump} title="Jump to latest" aria-label="Jump to latest">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 5v14M6 13l6 6 6-6" /></svg>
          </button>
        )}
        <div className="sub-state" role="status">{p.line}</div>
      </div>
    ),
  };
}
// #endregion

type Props<T> = {
  sub: string; parentTitle: string; onParent: () => void; onGone: () => void; onClose: () => void;
  modelName: (id: string) => string; bars: React.ReactNode; status: React.ReactNode;
  fold: (events: unknown[], from?: T[]) => T[];
  rows: (items: T[], busy: boolean, visible: number) => React.ReactNode;
};
export function SubChat<T>({ sub, parentTitle, onParent, onGone, onClose, modelName, bars, status, fold, rows }: Props<T>) {
  const read = useSubTranscript<T>(sub, fold, onGone);
  const { items, loaded } = read, busy = read.status?.state === "running";
  const list = useRef<HTMLDivElement>(null), box = useRef<HTMLTextAreaElement>(null);
  const trail = useTrail();
  const [visible, setVisible] = useState(FIRST);
  const [atBottom, setAtBottom] = useState(true);
  const [since] = useState(() => Date.now()); // when this transcript was first asked for
  const awaited = !loaded && !read.failed;
  useLayoutEffect(() => (awaited ? preload.opening() : undefined), [awaited]);
  const held = useRef<number | null>(null); // how far the end was, kept while rows are added above
  const opened = useRef(false), top = useRef(false), had = useRef(items.length);
  // read back from the end, new rows must not push the first mounted ones out
  useEffect(() => {
    const more = items.length - had.current;
    had.current = items.length;
    if (more > 0 && !trail.following) setVisible((v) => v + more);
  }, [items.length]);

  useLayoutEffect(() => {
    const el = list.current;
    if (!el || !loaded) return;
    if (top.current) { top.current = false; el.scrollTop = 0; return; }
    if (held.current !== null) { el.scrollTop = el.scrollHeight - held.current; held.current = null; return; }
    if (!opened.current) { opened.current = true; trail.resume(); }
    trail.pin(el, items.length);
    setAtBottom(trail.following || fromBottom(el) <= 8);
  }, [items, visible, loaded]);
  // Home, End and the paging keys scroll it at once, as with a chat's empty box
  useEffect(() => { if (!window.matchMedia("(pointer: coarse)").matches) list.current?.focus({ preventScroll: true }); }, []);

  const onScroll = useCallback(() => {
    const el = list.current;
    if (!el) return;
    trail.scrolled(el);
    setAtBottom(trail.following || fromBottom(el) <= 8);
    if (el.scrollTop < el.clientHeight * 2 && visible < items.length && held.current === null) { held.current = el.scrollHeight - el.scrollTop; setVisible(visible + STEP); }
  }, [items.length, visible]);
  const toLatest = () => { const el = list.current; if (!el) return; trail.resume(); setAtBottom(true); trail.pin(el, items.length); };
  const toTop = () => {
    const el = list.current;
    if (!el) return;
    trail.up(el);
    if (visible < items.length) { top.current = true; setVisible(items.length); } else el.scrollTop = 0;
  };

  const thread = (
    <div className="scroll" ref={list} tabIndex={-1} onScroll={onScroll} {...trail.handlers}>
      {items.length ? rows(items, busy, visible) : loaded ? <NoMessages /> : read.failed ? null : <LoadLine since={since} />}
    </div>
  );
  return (
    <ChatView {...subViewProps({
      title: read.label || "Subagent", model: read.model ? modelName(read.model) : "", parent: { title: parentTitle, onOpen: onParent }, onClose,
      bars, thread, line: read.status ? statusLine(read.status) : "",
      status: <>{read.failed && <div className="net-banner warn">{read.failed}</div>}{status}</>,
      jump: !atBottom && items.length ? toLatest : null,
      keys: { covered: false, list, box, trail, toTop, toLatest },
    })} />
  );
}
