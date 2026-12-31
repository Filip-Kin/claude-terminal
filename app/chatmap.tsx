// The chat map: the chats as a tree, the messages between them as lines, on a surface to drag and zoom.
// Loaded on demand (React.lazy in main.tsx). Data: GET /app/api/chat-map, asked again while it is open.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  NODE_H, NODE_W, ageOpacity, bestPerRow, fitView, layoutTree, links, messageCurve, nodeLabel, parentPath, zoomAt,
  type MapData, type MapNode, type Point, type Size, type View,
} from "./chatmap-layout";

const POLL_MS = 4000, TAP_PX = 6, DOUBLE_MS = 350, DOUBLE_PX = 30;

function useChatMap(): { data: MapData | null; error: string | null } {
  const [data, setData] = useState<MapData | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let dead = false, busy = false;
    const pull = async () => {
      if (busy) return;
      busy = true;
      try {
        const r = await fetch("/app/api/chat-map");
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = (await r.json()) as MapData;
        if (!dead) { setData(j); setError(null); }
      } catch (e) {
        console.error("[chatmap] not loaded:", e);
        if (!dead) setError((e as Error).message);
      } finally { busy = false; }
    };
    void pull();
    const t = setInterval(() => { if (!document.hidden) void pull(); }, POLL_MS);
    return () => { dead = true; clearInterval(t); };
  }, []);
  return { data, error };
}

// What the pointers are doing: one drags the scene or a node, two pinch.
type Gesture = { at: Map<number, Point>; node: string | null; start: Point; origin: Point; moved: boolean; pinched: boolean };

export default function ChatMapOverlay({ onClose, onOpen, modelName }: { onClose: () => void; onOpen: (id: string) => void; modelName: (model: string) => string }) {
  const { data, error } = useChatMap();
  const svgRef = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState<Size>(() => ({ w: window.innerWidth, h: window.innerHeight }));
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const [dragged, setDragged] = useState<Map<string, Point>>(new Map());
  const gesture = useRef<Gesture | null>(null);
  const tapped = useRef<string | null>(null);
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null);

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const watch = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // wheel and trackpad pinch: a native listener, React's cannot stop the page from zooming
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect(), step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      setView((v) => zoomAt(v, e.clientX - r.left, e.clientY - r.top, Math.exp(-step * (e.ctrlKey ? 0.01 : 0.0015))));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Laid out again only when a chat comes, goes or gets its starter, or the screen turns; a dragged node stays where it was put.
  const nodes = data?.nodes ?? [];
  const tall = size.h > size.w;
  const shape = nodes.map((n) => `${n.id}<${n.parent ?? ""}`).sort().join(" ");
  const { laid, perRow } = useMemo(() => {
    const sorted = [...nodes].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)), perRow = bestPerRow(sorted, size);
    return { laid: layoutTree(sorted, perRow), perRow };
  }, [shape, tall]);
  const at = useMemo(() => new Map([...laid].map(([id, p]) => [id, dragged.get(id) ?? p])), [laid, dragged]);
  const atRef = useRef(at); atRef.current = at;
  const fit = useCallback(() => setView(fitView(atRef.current.values(), size)), [size]);
  const fitted = useRef(""); // the arrangement the view was last fitted to: the first paint, then a turned or regrouped map
  const arrangement = `${tall} ${perRow}`;
  useEffect(() => { if (at.size && fitted.current !== arrangement) { fitted.current = arrangement; fit(); } }, [at, arrangement, fit]);

  const local = (e: React.PointerEvent): Point => { const r = svgRef.current!.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    tapped.current = null;
    const p = local(e), g = gesture.current;
    if (g) { g.at.set(e.pointerId, p); g.pinched = true; g.node = null; return; }
    const node = (e.target as Element).closest("[data-id]")?.getAttribute("data-id") ?? null;
    gesture.current = { at: new Map([[e.pointerId, p]]), node, start: p, origin: (node && at.get(node)) || { x: 0, y: 0 }, moved: false, pinched: false };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const g = gesture.current, was = g?.at.get(e.pointerId);
    if (!g || !was) return;
    const p = local(e);
    if (g.at.size > 1) {
      const other = [...g.at].find(([id]) => id !== e.pointerId)![1];
      const before = Math.hypot(was.x - other.x, was.y - other.y), after = Math.hypot(p.x - other.x, p.y - other.y);
      const from = { x: (was.x + other.x) / 2, y: (was.y + other.y) / 2 }, to = { x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 };
      g.at.set(e.pointerId, p);
      setView((v) => zoomAt({ ...v, x: v.x - (to.x - from.x) / v.k, y: v.y - (to.y - from.y) / v.k }, to.x, to.y, before > 0 ? after / before : 1));
      return;
    }
    if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) < TAP_PX) return;
    const from = g.moved ? was : g.start;
    g.moved = true;
    g.at.set(e.pointerId, p);
    const id = g.node;
    if (id) {
      const to = { x: g.origin.x + (p.x - g.start.x) / view.k, y: g.origin.y + (p.y - g.start.y) / view.k };
      setDragged((d) => new Map(d).set(id, to));
    } else setView((v) => ({ ...v, x: v.x - (p.x - from.x) / v.k, y: v.y - (p.y - from.y) / v.k }));
  };
  const onPointerEnd = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g?.at.delete(e.pointerId) || g.at.size) return;
    gesture.current = null;
    if (e.type !== "pointerup" || g.moved || g.pinched) { lastTap.current = null; return; }
    if (g.node) { tapped.current = g.node; return; }
    const p = local(e), last = lastTap.current, t = e.timeStamp;
    if (last && t - last.t < DOUBLE_MS && Math.hypot(p.x - last.x, p.y - last.y) < DOUBLE_PX) { lastTap.current = null; fit(); }
    else lastTap.current = { t, x: p.x, y: p.y };
  };
  // A chat opens on the click, not on the lifted finger: else the click that follows lands on the chat behind.
  const onClick = () => { const id = tapped.current; tapped.current = null; if (id) onOpen(id); };

  const lines = data ? links(data.edges, data.now).flatMap((l) => {
    const a = at.get(l.a), b = at.get(l.b);
    return a && b ? [{ ...l, ...messageCurve(a, b, l.back), opacity: ageOpacity(data.now - l.ts) }] : [];
  }) : [];
  const dots = lines.flatMap((l) => [
    ...(l.freshAB ? [{ key: l.key + " ab", d: l.d, reverse: l.back }] : []),
    ...(l.freshBA ? [{ key: l.key + " ba", d: l.d, reverse: !l.back }] : []),
  ]);

  const families = new Map<string, Point[]>(); // starter -> where its chats stand
  for (const n of nodes) {
    const p = at.get(n.id);
    if (p && n.parent) families.set(n.parent, [...(families.get(n.parent) ?? []), p]);
  }

  const node = (n: MapNode) => {
    const p = at.get(n.id);
    if (!p) return null;
    const model = n.model ? modelName(n.model) : "";
    const state = n.waiting ? "waiting" : n.busy ? "busy" : n.open ? "idle" : "closed";
    return (
      <g key={n.id} data-id={n.id} className={`cm-node ${state}${n.typed ? " typed" : ""}`} transform={`translate(${p.x} ${p.y})`}
        role="button" tabIndex={0} aria-label={n.name} onKeyDown={(e) => { if (e.key === "Enter") onOpen(n.id); }}>
        <title>{n.title}</title>
        <rect width={NODE_W} height={NODE_H} rx={10} />
        {state === "waiting" && <circle className="cm-halo" cx={13} cy={NODE_H / 2} r={7} />}
        {state !== "closed" && <circle className="cm-dot" cx={13} cy={NODE_H / 2} r={4} />}
        <text className="cm-name" x={25} y={model ? 19 : 26}>{nodeLabel(n)}</text>
        {model && <text className="cm-model" x={25} y={34}>{model}</text>}
      </g>
    );
  };

  return (
    // the app's own swipe (sidebar in and out) does not reach the map
    <div className="cm-root" role="dialog" aria-label="Map" onTouchStart={(e) => e.stopPropagation()}>
      <svg ref={svgRef} className="cm-svg" viewBox={`${view.x} ${view.y} ${size.w / view.k} ${size.h / view.k}`}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd} onClick={onClick}>
        <defs>
          <marker id="cm-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto">
            <path d="M0 0L8 4L0 8z" />
          </marker>
        </defs>
        {[...families].map(([id, children]) => {
          const up = at.get(id);
          return up ? <path key={id} className="cm-tree" d={parentPath(up, children)} /> : null;
        })}
        {lines.map((l) => <path key={l.key} className="cm-msg" d={l.d} opacity={l.opacity} markerEnd="url(#cm-arrow)" />)}
        {nodes.map(node)}
        {dots.map((d) => (
          <circle key={d.key} className="cm-travel" r={4.5}>
            <animateMotion dur="1.5s" repeatCount="indefinite" path={d.d} calcMode="linear" keyTimes="0;1" keyPoints={d.reverse ? "1;0" : "0;1"} />
          </circle>
        ))}
        {lines.filter((l) => l.count > 1).map((l) => (
          <g key={l.key} className="cm-count" transform={`translate(${l.mid.x} ${l.mid.y})`}>
            <circle r={9} />
            <text y={3.5}>{l.count}</text>
          </g>
        ))}
      </svg>
      <button className="cm-close" onClick={onClose} aria-label="Close" title="Close">×</button>
      {error ? <div className="cm-state err">Map failed: {error}</div> : data && !nodes.length && <div className="cm-state">No chats</div>}
      {data && (
        <div className="cm-pills">
          <span>Chats {nodes.length}</span>
          <span>Messages {data.edges.length}</span>
        </div>
      )}
    </div>
  );
}
