// The launcher: Ctrl+F (Cmd+F on a Mac) opens a field over whatever is shown; Enter goes to what was found.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Glyph } from "./map-icons";
import { allChats, loadChats, watchChats } from "./chat-links";
import { clearRevealed, dayOf, found, holdFocus, keyAct, kindWord, rank, readSources, recentPast, searchNames, sources, withHits, withNamed, type Found, type Hit, type Named } from "./launcher.ts";

const MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const REMOTE = ".xterm, .browser-screen, .browser-view";
const PAUSE_MS = 250;
export type MessageSearch = (q: string) => Promise<{ results?: Hit[] }>;
type Props = { search: MessageSearch; onGo: (f: Found, query: string) => void };

export function Launcher({ search, onGo }: Props) {
  const [open, setOpen] = useState(false);
  const back = useRef<() => void>(() => {}), openRef = useRef(false), empty = useRef(true), panel = useRef<{ key: (act: string) => void } | null>(null);
  openRef.current = open;
  const shut = (restore: boolean) => { openRef.current = false; setOpen(false); if (restore) back.current(); };
  useEffect(() => {
    // on the window, ahead of everything under it: Escape here closes this and nothing else
    const onKey = (e: KeyboardEvent) => {
      const act = keyAct(e, openRef.current, MAC, !!(e.target as Element | null)?.closest?.(REMOTE));
      if (!act) return;
      if (act === "pass") { shut(true); return; }
      e.preventDefault();
      e.stopImmediatePropagation();
      if (act === "open") { back.current = holdFocus(document.activeElement as HTMLElement | null); empty.current = true; openRef.current = true; setOpen(true); }
      else if (act === "close") { if (empty.current) clearRevealed(); shut(true); }
      else panel.current?.key(act);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  if (!open) return null;
  return <Panel ref_={panel} search={search} onEmpty={(v) => { empty.current = v; }} onClose={() => shut(true)}
    onGo={(f, q) => { shut(true); onGo(f, q); }} />;
}

type PanelProps = Props & { ref_: React.MutableRefObject<{ key: (act: string) => void } | null>; onEmpty: (empty: boolean) => void; onClose: () => void };
function Panel({ ref_, search, onGo, onEmpty, onClose }: PanelProps) {
  const [query, setQuery] = useState(""), [at, setAt] = useState(0), [read, setRead] = useState(0), [done, setDone] = useState(false);
  const [error, setError] = useState(""), [hits, setHits] = useState<{ q: string; list: Hit[] }>({ q: "", list: [] });
  const [named, setNamed] = useState<{ q: string; list: Named[] }>({ q: "", list: [] });
  const field = useRef<HTMLInputElement>(null), list = useRef<HTMLUListElement>(null);
  const q = query.trim();
  useEffect(() => { field.current?.focus(); }, []);
  useEffect(() => {
    let dead = false;
    const again = () => { if (!dead) setRead((n) => n + 1); };
    const stop = watchChats(again);
    void loadChats();
    readSources().then(() => { if (!dead) { setError(""); setDone(true); again(); } }).catch((e: Error) => { console.error("[launcher] map not read:", e); if (!dead) { setError(`Map not loaded: ${e.message}`); setDone(true); } });
    return () => { dead = true; stop(); };
  }, []);
  useEffect(() => {
    if (q.length < 2) return;
    let dead = false;
    const t = setTimeout(() => {
      search(q).then((d) => { if (!dead) setHits({ q, list: d.results ?? [] }); })
        .catch((e: Error) => { console.error("[launcher] messages not searched:", e); if (!dead) { setHits({ q, list: [] }); setError(`Search failed: ${e.message}`); } });
      searchNames(q).then((list) => { if (!dead) setNamed({ q, list }); })
        .catch((e: Error) => { console.error("[launcher] names not searched:", e); if (!dead) { setNamed({ q, list: [] }); setError(`Search failed: ${e.message}`); } });
    }, PAUSE_MS);
    return () => { dead = true; clearTimeout(t); };
  }, [q]);
  const all = useMemo(() => found(sources.data, sources.lists, allChats()), [read]);
  const rows = useMemo(() => (q ? withHits(withNamed(rank(all, q), all, named.q === q ? named.list : [], sources.data), all, hits.q === q ? hits.list : []) : recentPast(all)), [all, q, named, hits]);
  const index = Math.min(at, Math.max(0, rows.length - 1));
  onEmpty(!query);
  ref_.current = { key: (act) => {
    if (act === "up" || act === "down") setAt(rows.length ? (index + (act === "up" ? rows.length - 1 : 1)) % rows.length : 0);
    else if (act === "go" && rows[index]) onGo(rows[index], q);
  } };
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [index, rows]);
  const now = Date.now(), pending = !done || (q.length >= 2 && (hits.q !== q || named.q !== q));
  return (
    <div className="lx-scrim" onPointerDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); onClose(); } }} onTouchStart={(e) => e.stopPropagation()}>
      <div className="lx" role="dialog" aria-modal="true" aria-label="Search">
        <input ref={field} className="lx-field" type="text" value={query} placeholder="Search" aria-label="Search" role="combobox" aria-expanded={rows.length > 0} aria-controls="lx-list"
          aria-activedescendant={rows[index] ? "lx-" + index : undefined} autoComplete="off" spellCheck={false} onChange={(e) => { setQuery(e.target.value); setAt(0); setError(""); }} />
        {rows.length > 0 && (
          <ul ref={list} id="lx-list" className="lx-list" role="listbox" aria-label="Results">
            {rows.map((f, i) => (
              <li key={f.key} id={"lx-" + i} role="option" aria-selected={i === index} className="lx-row" title={f.label}
                onMouseDown={(e) => e.preventDefault()} onMouseMove={() => { if (i !== index) setAt(i); }} onClick={() => onGo(f, q)}>
                <span className="lx-icon"><Glyph name={f.icon} /></span>
                <span className="lx-text">
                  <span className="lx-label">{f.label}</span>
                  <span className="lx-sub">{[f.project, kindWord(f), f.note].filter(Boolean).join(" · ")}</span>
                </span>
                {f.what === "past" && <span className="lx-day">{dayOf(f.at, now)}</span>}
              </li>
            ))}
          </ul>
        )}
        {error ? <div className="lx-state err" role="status">{error}</div> : !rows.length && !pending && <div className="lx-state" role="status">No matches</div>}
      </div>
    </div>
  );
}
