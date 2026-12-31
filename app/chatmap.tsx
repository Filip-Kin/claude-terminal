// The map: everything Claude touches as objects, held together by links, with every interaction a pulse on
// a wire. A force-directed cluster to drag and zoom. Far: one glowing node per project. Mid: its live chats
// bloom out. Near: they are windows with their last lines, past chats and notes around them.
// Loaded on demand (React.lazy in main.tsx). Data: GET /app/api/chat-map, asked again while it is shown.
// Objects, links and events only (map-model.ts); what a kind looks like and does is map-kinds.ts's to say.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  anchored, hubSize, awake, between, boundsOf, neighbours, carryKeys, causeOf, clustersFor, discCurve, fitRect, folded, layoutGraph, levelFor, lookAt, messageCurve, mostUrgent, newEvents,
  nodeRadius, statusOf, topLinks, wires, zoomAt, K_MID, K_NEAR, PAD,
  type Disc, type GraphLayout, type Point, type Rect, type Size, type TailLine, type View,
} from "./chatmap-layout";
import { HUB_H, HUB_W, WORK_EVENTS, kindOf, linkOf, tintOf, type Level, type Look } from "./map-kinds";
import { Glyph, hasGlyph } from "./map-icons";
import { createFx, parseCurve, type Cover, type Halo, type Light, type Spark, type Wire } from "./map-fx";
import { hubUnder, matching, TAP_MS } from "./map-tap";
import { LAYERS, readHidden, saveHidden, withoutLayers } from "./map-layers";
import { WEIGHTS, type MapData, type MapEvent, type MapObject, type MapStatus } from "./map-model";

const NARROW = 640, HELD_MS = 60_000, HOME_HUB = "project:home", FOUND_MS = 2500, POLL_MS = 4000, TAIL_MS = 1500, TAP_PX = 6, DOUBLE_MS = 350, DOUBLE_PX = 30, HOLD_MS = 450, FLY_MS = 250, PULSE_MS = 600, FLASH_MS = 3000, MERGE_SHOWN_MS = 8000;

// What the map was when it was last left (a chat opened from it, the list mode): it comes back as it was.
type Kept = { data: MapData; view: View; level: Level; laid: GraphLayout; size: Size; hot: Map<string, number>; fitted: boolean; moved: boolean };
let kept: Kept | null = null;

function useMapData(tails: boolean, asked: string | null): { data: MapData | null; error: string | null; pull: () => void } {
  const [data, setData] = useState<MapData | null>(kept?.data ?? null);
  const [error, setError] = useState<string | null>(null);
  const pullRef = useRef<() => void>(() => {});
  useEffect(() => {
    let dead = false, busy = false, again = false;
    const pull = async () => {
      if (busy) { again = true; return; }
      busy = true;
      try {
        const q = new URLSearchParams({ ...(tails ? { tails: "1" } : {}), ...(asked ? { focus: asked } : {}) }).toString();
        const r = await fetch("/app/api/chat-map" + (q ? "?" + q : ""));
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = (await r.json()) as MapData;
        if (!dead) { setData(j); setError(null); }
      } catch (e) {
        console.error("[chatmap] not loaded:", e);
        if (!dead) setError((e as Error).message);
      } finally { busy = false; }
      if (again && !dead) { again = false; void pull(); }
    };
    pullRef.current = () => void pull();
    void pull();
    const t = setInterval(() => { if (!document.hidden) void pull(); }, tails ? TAIL_MS : POLL_MS);
    return () => { dead = true; clearInterval(t); };
  }, [tails, asked]);
  return { data, error, pull: useCallback(() => pullRef.current(), []) };
}

// #region pulses
type Pulse = { key: string; event: MapEvent };
// What is in flight on the wires: each new event for FLASH_MS.
function usePulses(data: MapData | null): Pulse[] {
  const [pulses, setPulses] = useState<Pulse[]>([]);
  const seen = useRef<number | null>(null), timers = useRef(new Set<ReturnType<typeof setTimeout>>()), serial = useRef(0);
  useEffect(() => {
    if (!data) return;
    const before = seen.current, next = newEvents(data.events, before, data.now);
    seen.current = next.seen;
    if (!next.fresh.length) return;
    // one answer holds some seconds of events: they leave in the order and at the pace they happened
    const now = performance.now(), born = next.fresh.map((event) => ({ key: String(++serial.current), event, born: now + Math.min(POLL_MS, Math.max(0, event.ts - (before ?? event.ts))) }));
    setPulses((p) => [...p, ...born]);
    const t = setTimeout(() => { timers.current.delete(t); setPulses((p) => p.filter((x) => !born.includes(x))); }, POLL_MS + FLASH_MS);
    timers.current.add(t);
  }, [data]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  return pulses;
}
// #endregion

// #region objects
// A window's lines, newest at the bottom; a line that is new slides in.
function Lines({ lines, ops }: { lines: string[]; ops?: string[] }) {
  const kept = useRef<TailLine[]>([]);
  const keyed = useMemo(() => (kept.current = carryKeys(kept.current, lines)), [lines.join("\n")]);
  return <div className="cm-lines">{keyed.map((l, i) => <div key={l.key} className={ops?.[i] ? `cm-line ${ops[i]}` : "cm-line"}>{l.text}</div>)}</div>;
}

const tint = (hub: string) => ({ "--tint": `var(--cm-p${tintOf(hub)})` });
const Pill = ({ status }: { status: MapStatus }) => (status === "waiting" ? <span className="cm-pill waiting">Waiting</span> : status === "ready" ? <span className="cm-pill">✓ Ready</span> : null);
// A provider's own mark (the one the model picker shows); null: no such provider.
export type MarkOf = (provider: string) => React.ReactNode;
const Marks = React.createContext<MarkOf>(() => null);
// An object's glyph: its provider's mark, a glyph or image of its own `icon`, else its kind's (by its type where the kind has one).
function Icon({ object }: { object: MapObject }) {
  const mark = React.useContext(Marks)(object.icon ?? "");
  return mark ? <span className="cm-mark">{mark}</span> : <Glyph name={object.icon && hasGlyph(object.icon) ? object.icon : kindOf(object.kind).bySub?.[object.sub ?? ""] ?? kindOf(object.kind).icon} />;
}
// The round node every object is: its glyph in a status ring, and a load ring round that.
function Disc_({ object, size, load }: { object: MapObject; size: number; load?: number }) {
  return (
    <span className="cm-disc" style={{ width: size, height: size }}>
      {load !== undefined && <span className="cm-load" style={{ "--load": load } as React.CSSProperties} />}
      <Icon object={object} />
    </span>
  );
}

type NodeProps = { object: MapObject; look: Look; at: Point; from: Point | null; status: MapStatus; weight: number; stack: boolean; label: string; still: boolean; lit: boolean; onTap: () => void; into?: Point; found: boolean }; // into: the branch it was just merged into, from here
// One object as a node or a window. `from`: where it blooms from when it first appears.
function Item({ object, look, at, from, status, weight, stack, label, still, onTap, lit, into, found }: NodeProps) {
  const [born] = useState(from);
  const grow = look.grow[0] + (look.grow[1] - look.grow[0]) * weight, window_ = look.shape === "window", rows = object.detail?.rows ?? [];
  const style = {
    transform: `translate(${at.x}px, ${at.y}px)`, width: look.w, height: look.h, zIndex: 1 + Math.round(weight * 10), ...tint(object.group ?? object.id),
    ...(into ? { "--mx": `${into.x}px`, "--my": `${into.y}px` } : {}),
    ...(born ? { "--fx": `${born.x - at.x - look.w / 2}px`, "--fy": `${born.y - at.y - look.h / 2}px` } : {}),
  } as React.CSSProperties;
  return (
    <div data-drift={still ? undefined : object.id} className={`cm-slot${found ? " found" : ""}${born ? " bloom" : ""}${still ? " still" : ""}${lit ? " lit" : ""}${into ? " merging" : ""}`} style={style}>
      <div className={`cm-item cm-${look.shape} ${status}${object.direct ? " direct" : ""}${object.dim ? " dim" : ""}${stack ? " stack" : ""}`}
        style={{ "--w": weight, ...(window_ ? { transform: `scale(${grow})`, "--g": grow } : {}) } as React.CSSProperties}
        data-kind={object.kind} data-tap={"object:" + object.id} data-drag={window_ ? undefined : object.id} role="button" tabIndex={0} aria-label={object.label} title={[object.label, object.sub].filter(Boolean).join(" · ")}
        onKeyDown={(e) => { if (e.key === "Enter") onTap(); }}>
        <Pill status={status} />
        {window_ ? (
          <>
            <div className="cm-head" data-drag={object.id}>
              <span className="cm-mini"><Icon object={object} /></span>
              <span className="cm-name">{object.label}</span>
              {object.sub && <span className="cm-model">{object.sub}</span>}
            </div>
            <Lines lines={object.detail?.lines ?? []} ops={object.detail?.ops} />
            <div className={"cm-phase" + (status === "waiting" ? " waiting" : "")}>{status === "waiting" ? "Waiting" : rows.map((r) => [r.label, r.value].filter(Boolean).join(" · ")).join("  ")}</div>
          </>
        ) : (
          <>
            <Disc_ object={object} size={Math.round(look.disc * grow)} load={object.load} />
            <span className="cm-name">{object.label}</span>
            {label && <span className="cm-kind">{label}</span>}
          </>
        )}
      </div>
    </div>
  );
}
// #endregion

// #region composer
// `now`: the server's clock, so a result of this chat counts as unread from here. null: started; else the reason.
export type StartInCircle = (text: string, circle: string, now: number) => Promise<string | null>;
let draft = { circle: "", text: "" }; // kept when the map is left on the way to a chat
const draftText = (hub: string) => (hub.endsWith(":" + draft.circle) ? draft.text.trim() : "");

function Composer({ circle, name, now, start, onStarted, onClose }: { circle: string; name: string; now: number; start: StartInCircle; onStarted: () => void; onClose: () => void }) {
  const [text, setText] = useState(draft.circle === circle ? draft.text : "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { box.current?.focus(); }, [circle]);
  const write = (value: string) => { setText(value); draft = { circle, text: value }; };
  const send = async () => {
    if (sending || !text.trim()) return;
    setSending(true); setError(null);
    const why = await start(text.trim(), circle, now);
    setSending(false);
    if (why === null) { write(""); onStarted(); } else setError(why);
  };
  return (
    <form className="cm-composer" aria-label="New chat" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <div className="cm-composer-head">
        <span>New chat · {name}</span>
        <button type="button" onClick={onClose} aria-label="Close" title="Close">×</button>
      </div>
      <textarea ref={box} rows={4} value={text} aria-label="Message" onChange={(e) => write(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !matchMedia("(pointer: coarse)").matches) { e.preventDefault(); void send(); } }} />
      <div className="cm-composer-foot">
        <span className="cm-composer-err">{error && `Start failed: ${error}`}</span>
        <button type="submit" className="cm-send" disabled={sending || !text.trim()}>Send</button>
      </div>
    </form>
  );
}
// #endregion

// What the pointers are doing: one drags the scene or an object, two pinch.
type Gesture = { at: Map<number, Point>; node: string | null; start: Point; origin: Point; moved: boolean; pinched: boolean };
type Props = {
  onMenu: () => void; onOpen: (id: string, at?: number) => void; onStart: StartInCircle;
  unread: (id: string, at: number) => boolean; // the sidebar's definition
  onView: (chat: string, artifact: string) => Promise<string | null>; // null: shown, else why not
  markOf: MarkOf;
  goTo: { id: string; n: number } | null; // a chat picked outside the map: fly to it
  query: string; enter: number;           // the search text; enter: fly to its first match
};
const lastAwake = new Map<string, number>(); // when each object last had reason for a window
const pins = new Map<string, Point>(); // objects a person dragged, from their hub's centre: for the session
const hubBox = (h: Disc, s: Size = { w: HUB_W, h: HUB_H }): Rect => ({ x: h.x - s.w / 2, y: h.y - s.h / 2, w: s.w, h: s.h });

export default function ChatMapOverlay({ onMenu, onOpen, onStart, onView, unread, markOf, goTo, query, enter }: Props) {
  const [level, setLevel] = useState<Level>(kept?.level ?? "far");
  const [asked, setAsked] = useState<string | null>(null); // a chat the map does not hold until it is asked for
  const { data: live, error, pull } = useMapData(level === "near", asked);
  const [hidden, setHidden] = useState(readHidden);
  const data = useMemo(() => (live ? withoutLayers(live, hidden) : null), [live, hidden]);
  const pulses = usePulses(data);
  const toggle = (layer: string) => setHidden((h) => { const next = new Set(h); if (!next.delete(layer)) next.add(layer); saveHidden(next); return next; });
  const stageRef = useRef<HTMLDivElement>(null), worldRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size>(() => kept?.size ?? { w: window.innerWidth, h: window.innerHeight });
  const view = useRef<View>(kept?.view ?? { x: 0, y: 0, k: 1 });
  const levelRef = useRef<Level | null>(null);
  const flight = useRef(0), flying = useRef(false);
  const anchor = useRef<Point>({ x: 0, y: 0 }); // the world point a new level's layout keeps in place
  const next = useRef<{ hub: string; object?: string } | null>(null); // where to fly once the level's layout stands
  const [composer, setComposer] = useState<string | null>(null); // the hub a new chat is being written for
  const [note, setNote] = useState<({ rows: { label: string; value: string }[] } & Point) | null>(null);
  const [drag, setDrag] = useState<(Point & { id: string }) | null>(null);
  const [focus, setFocus] = useState<string | null>(null); // the object pointed at: its wires light, the rest dims
  const hold = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [pinned, setPinned] = useState(0);
  const gesture = useRef<Gesture | null>(null);
  const tapped = useRef<{ tap: string; at: Point } | null>(null);
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null);
  const dismissed = useRef(false), downAt = useRef(0), empty = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [found, setFound] = useState<string | null>(null); // the object just flown to
  const canvasRef = useRef<HTMLCanvasElement>(null), fx = useRef<ReturnType<typeof createFx> | null>(null);
  const [here, setHere] = useState<string | null>(null); // the hub the screen is in, while its label is off it
  const places = useRef<{ laid: GraphLayout; size: Size } | null>(null);
  const moved = useRef(kept?.moved ?? false); // a person moved the view: until then it follows the whole map
  const restore = useRef(kept);

  // #region camera: the world is moved on the element itself, so that a pan renders nothing
  const show = useCallback((v: View, about?: Point) => {
    const world = worldRef.current;
    if (!world) return;
    if (v.k !== view.current.k || !levelRef.current) {
      world.style.setProperty("--u", String(1 / v.k));
      const to = flying.current ? levelRef.current : levelFor(v.k, levelRef.current);
      if (to && to !== levelRef.current) {
        const p = about ?? { x: (places.current?.size.w ?? 0) / 2, y: (places.current?.size.h ?? 0) / 2 };
        anchor.current = { x: v.x + p.x / v.k, y: v.y + p.y / v.k };
        levelRef.current = to; setLevel(to);
      }
    }
    view.current = v;
    const now = places.current;
    if (now) {
      const x = v.x + now.size.w / 2 / v.k, y = v.y + now.size.h / 2 / v.k;
      const inside = [...now.laid.hubs].find(([, h]) => Math.hypot(h.x - x, h.y - y) < h.r);
      const off = inside && ((inside[1].x - v.x) * v.k < 0 || (inside[1].x - v.x) * v.k > now.size.w || (inside[1].y - v.y) * v.k < 30 || (inside[1].y - v.y) * v.k > now.size.h);
      setHere(off && levelRef.current !== "far" ? inside![0] : null);
    }
    world.style.transform = `translate(${-v.x * v.k}px, ${-v.y * v.k}px) scale(${v.k})`;
  }, []);
  const halt = useCallback(() => { cancelAnimationFrame(flight.current); flying.current = false; }, []);
  const fly = useCallback((to: View) => {
    halt();
    const from = view.current, began = performance.now(), area = places.current?.size ?? size;
    flying.current = true;
    const step = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - began) / FLY_MS));
      show(between(from, to, 1 - (1 - t) ** 3, area));
      if (t < 1) flight.current = requestAnimationFrame(step); else flying.current = false;
    };
    flight.current = requestAnimationFrame(step);
  }, [halt, show, size]);
  useEffect(() => halt, [halt]);
  useEffect(() => () => clearTimeout(empty.current), []);
  useEffect(() => {
    const canvas = canvasRef.current, world = worldRef.current;
    if (!canvas || !world) return;
    fx.current = createFx(canvas, world, () => view.current);
    return () => { fx.current?.stop(); fx.current = null; };
  }, []);
  useEffect(() => { fx.current?.resize(size.w, size.h); }, [size.w, size.h]);
  // #endregion

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const watch = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (note) setNote(null); else if (composer) setComposer(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [note, composer]);
  // wheel and trackpad pinch: a native listener, React's cannot stop the page from zooming
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      halt(); setNote(null); moved.current = true;
      const r = el.getBoundingClientRect(), step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY, p = { x: e.clientX - r.left, y: e.clientY - r.top };
      show(zoomAt(view.current, p.x, p.y, Math.exp(-step * (e.ctrlKey ? 0.01 : 0.0015))), p);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [halt, show]);

  // #region what is on the map
  const raw = data?.objects ?? [], links = data?.links ?? [];
  // recomputed each render: a read marker changes without new data
  const objects = raw.map((o) => {
    const status = statusOf(o, unread);
    const weight = status === "ready" ? Math.max(o.weight, WEIGHTS.ready) : o.weight;
    return { ...o, status, weight, awake: awake({ ...o, status }, lastAwake, data?.now ?? 0) };
  });
  const byId = new Map(objects.map((o) => [o.id, o]));
  const hubs = objects.filter((o) => !o.group);
  const members = new Map<string, typeof objects>();
  for (const o of objects) if (o.group) members.set(o.group, [...(members.get(o.group) ?? []), o]);
  const hubState = new Map(hubs.map((h) => {
    const mine = [h, ...(members.get(h.id) ?? [])];
    return [h.id, { urgent: mostUrgent(mine.map((o) => o.status)), cause: causeOf(mine) }];
  }));
  // which projects go to the middle is settled when the map opens: a chat turning busy later moves nothing
  const hot = useRef<Map<string, number> | null>(kept?.hot ?? null);
  if (data && !hot.current) {
    hot.current = new Map();
    for (const o of objects) if (o.group && o.status !== "off" && !o.dim) hot.current.set(o.group, Math.max(hot.current.get(o.group) ?? 0, o.status === "idle" ? 1 : 2));
  }
  // #endregion

  // #region layout
  const tall = size.h > size.w;
  const shape = !data ? "" : [...objects.filter((o) => !kindOf(o.kind).churns || lookAt(o, level)).map((o) => `${o.id}<${o.group ?? ""}:${o.kind}${lookAt(o, level)?.shape ?? "-"}`).sort(), ...links.map((l) => `${l.from}>${l.to}`).sort()].join(" ");
  const shown = useRef<GraphLayout | undefined>(kept?.laid);
  const laid = useMemo(() => {
    if (!shape) return { hubs: new Map(), at: new Map() } as GraphLayout;
    if (restore.current && shown.current) return shown.current; // back on the map: exactly as it was left
    const clusters = clustersFor(level, objects, links, hot.current ?? new Map(), pins);
    const out = anchored(layoutGraph(clusters, level, size.w / Math.max(1, size.h), shown.current), shown.current, anchor.current);
    return (shown.current = out);
  }, [shape, level, tall, pinned]);
  const fitted = useRef<boolean | null>(kept?.fitted ?? null); // the screen's shape the view was last fitted to
  const world = () => boundsOf([...laid.hubs.values()].map((h) => ({ x: h.x - h.r, y: h.y - h.r, w: 2 * h.r, h: 2 * h.r })));
  // A fitted view keeps clear of the fixed controls on a narrow screen: menu and layers above, counts below.
  const fitClear = (rect: Rect, min: number, max: number): View => {
    const narrow = size.w <= NARROW, top = narrow ? 56 : 0, v = fitRect(rect, { w: size.w, h: size.h - (narrow ? top + 44 : 0) }, min, max);
    return { ...v, y: v.y - top / v.k };
  };
  const fitAll = () => fitClear(world(), 0, K_MID - 0.02); // the whole map is the far level
  const clusterRect = (id: string): Rect => {
    const hub = laid.hubs.get(id)!;
    return boundsOf([hubBox(hub, hubSize(byId.get(id)!)), ...(members.get(id) ?? []).flatMap((o) => { const p = laid.at.get(o.id), l = lookAt(o, level); return p && l ? [{ ...p, w: l.w, h: l.h }] : []; })]);
  };
  // the view that shows a hub's chats, or one object in it, in the layout on screen
  const target = (hub: string, object?: string): View | null => {
    const o = object ? byId.get(object) : undefined, p = object ? laid.at.get(object) : undefined, l = o ? lookAt(o, level) : null;
    if (p && l) return fitClear({ ...p, w: l.w, h: l.h }, K_NEAR + 0.05, 1);
    if (!laid.hubs.has(hub)) return null;
    const rect = clusterRect(hub), v = fitClear(rect, K_MID + 0.12, K_NEAR - 0.1);
    // more than fits keeps the hub in the middle
    return rect.h * v.k > size.h || rect.w * v.k > size.w ? fitRect(hubBox(laid.hubs.get(hub)!, hubSize(byId.get(hub)!)), size, v.k, v.k) : v;
  };
  const zoomTo = (hub: string, object?: string) => {
    const to: Level = object ? "near" : "mid", h = laid.hubs.get(hub);
    if (!h) return;
    moved.current = true;
    if (levelRef.current === to) { const v = target(hub, object); if (v) fly(v); return; }
    halt();
    anchor.current = { x: h.x, y: h.y };
    next.current = { hub, object };
    levelRef.current = to; setLevel(to);
  };
  useLayoutEffect(() => {
    places.current = { laid, size };
    if (!laid.hubs.size) return;
    const back = restore.current;
    if (back) { restore.current = null; levelRef.current = back.level; worldRef.current?.style.setProperty("--u", String(1 / back.view.k)); show(back.view); return; }
    const to = next.current;
    if (to) { next.current = null; const v = target(to.hub, to.object); if (v) fly(v); return; }
    if (fitted.current !== tall || !moved.current) { fitted.current = tall; halt(); levelRef.current ??= "far"; show(fitAll()); }
  }, [laid, size.w, size.h]);
  // the last of the map, for the way back
  const leave = useRef<() => void>(() => {});
  leave.current = () => {
    if (data && shown.current && hot.current && fitted.current !== null) kept = { data, view: view.current, level: levelRef.current ?? "far", laid: shown.current, size, hot: hot.current, fitted: fitted.current, moved: moved.current };
  };
  useEffect(() => () => leave.current(), []);
  // #endregion

  // #region pointers
  const local = (e: React.PointerEvent): Point => { const r = stageRef.current!.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    tapped.current = null;
    const el = e.target as Element;
    if (el.closest("button")) return; // the "+" takes its own click
    halt(); dismissed.current = !!note; setNote(null);
    clearTimeout(empty.current);
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = local(e), g = gesture.current;
    if (g) { clearTimeout(hold.current); g.at.set(e.pointerId, p); g.pinched = true; g.node = null; setDrag(null); return; }
    const node = el.closest("[data-drag]")?.getAttribute("data-drag") ?? null;
    const hub = node ? laid.hubs.get(byId.get(node)?.group ?? "") : undefined, spot = node ? laid.at.get(node) : undefined;
    gesture.current = { at: new Map([[e.pointerId, p]]), node: hub && spot ? node : null, start: p, origin: spot ?? { x: 0, y: 0 }, moved: false, pinched: false };
    const tap = el.closest("[data-tap]")?.getAttribute("data-tap");
    if (tap) tapped.current = { tap, at: p };
    downAt.current = e.timeStamp;
    clearTimeout(hold.current);
    setFocus(null);
    const held = tap?.startsWith("object:") ? tap.slice("object:".length) : null;
    if (held && e.pointerType !== "mouse") hold.current = setTimeout(() => { setFocus(held); tapped.current = null; if (gesture.current) gesture.current.moved = true; }, HOLD_MS);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const g = gesture.current, was = g?.at.get(e.pointerId);
    if (!g || !was) return;
    const p = local(e), v = view.current;
    if (g.at.size > 1) {
      clearTimeout(hold.current);
      moved.current = true;
      const other = [...g.at].find(([id]) => id !== e.pointerId)![1];
      const d0 = Math.hypot(was.x - other.x, was.y - other.y), d1 = Math.hypot(p.x - other.x, p.y - other.y);
      const from = { x: (was.x + other.x) / 2, y: (was.y + other.y) / 2 }, to = { x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 };
      g.at.set(e.pointerId, p);
      show(zoomAt({ ...v, x: v.x - (to.x - from.x) / v.k, y: v.y - (to.y - from.y) / v.k }, to.x, to.y, d0 > 0 ? d1 / d0 : 1), to);
      return;
    }
    if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) < TAP_PX) return;
    const from = g.moved ? was : g.start;
    g.moved = true;
    clearTimeout(hold.current);
    g.at.set(e.pointerId, p);
    if (g.node) setDrag({ id: g.node, x: g.origin.x + (p.x - g.start.x) / v.k, y: g.origin.y + (p.y - g.start.y) / v.k });
    else { moved.current = true; show({ ...v, x: v.x - (p.x - from.x) / v.k, y: v.y - (p.y - from.y) / v.k }); }
  };
  const onPointerEnd = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g?.at.delete(e.pointerId) || g.at.size) return;
    gesture.current = null;
    clearTimeout(hold.current);
    if (e.pointerType !== "mouse") setFocus(null); // a finger that is gone holds nothing
    if (drag) { // it stays where it was let go
      const o = byId.get(drag.id), hub = laid.hubs.get(o?.group ?? ""), l = o ? lookAt(o, level) : null;
      if (hub && l) {
        pins.set(drag.id, { x: drag.x + l.w / 2 - hub.x, y: drag.y + l.h / 2 - hub.y });
        anchor.current = { x: hub.x, y: hub.y }; moved.current = true; setPinned((n) => n + 1);
      }
      setDrag(null);
    }
    if (e.type !== "pointerup" || g.moved || g.pinched) { lastTap.current = null; tapped.current = null; return; }
    if (tapped.current) { lastTap.current = null; return; }
    const p = local(e), last = lastTap.current, t = e.timeStamp;
    if (last && t - last.t < DOUBLE_MS && Math.hypot(p.x - last.x, p.y - last.y) < DOUBLE_PX) { lastTap.current = null; moved.current = false; anchor.current = { x: view.current.x, y: view.current.y }; fly(fitAll()); return; }
    lastTap.current = { t, x: p.x, y: p.y };
    if (t - downAt.current >= TAP_MS || dismissed.current) return; // the tap that closes a note does nothing else
    const v = view.current, at = { x: v.x + p.x / v.k, y: v.y + p.y / v.k };
    empty.current = setTimeout(() => compose(at), DOUBLE_MS); // a second tap in that time means "show all"
  };
  // A tap on empty space: a new chat where it was. An open, empty box moves there or closes.
  const compose = (at: Point) => {
    const can = [...laid.hubs].filter(([id]) => { const o = byId.get(id); return o && kindOf(o.kind).compose; });
    const home = can.find(([id]) => id === HOME_HUB)?.[0] ?? null, to = hubUnder(at, can, home);
    setComposer((open) => (!open ? to : draftText(open) ? open : open === to ? null : to));
  };
  const openObject = (id: string, at: Point) => {
    const o = byId.get(id);
    if (!o) return;
    const what = kindOf(o.kind).tap;
    if (what === "open" && o.open) onOpen(o.open.chat, o.at);
    else if (what === "view" && o.open?.artifact) void onView(o.open.chat, o.open.artifact).then((why) => { if (why) setNote({ rows: [{ label: o.label, value: why }], ...at }); });
    else if (what === "info") setNote({ rows: o.detail?.rows ?? [{ label: o.label, value: o.sub ?? "" }], ...at });
    else if (o.group) zoomTo(o.group, id);
  };
  // Acted on the click, not on the lifted finger: else the click that follows lands on what opens.
  const onClick = () => {
    const hit = tapped.current;
    tapped.current = null;
    if (!hit) return;
    const cut = hit.tap.indexOf(":"), what = hit.tap.slice(0, cut), id = hit.tap.slice(cut + 1);
    if (what === "node") zoomTo(id, hubState.get(id)?.cause?.id === id ? undefined : hubState.get(id)?.cause?.id);
    else if (what === "hub") zoomTo(id);
    else if (what === "area") { if (byId.get(id) && kindOf(byId.get(id)!.kind).compose) setComposer(id); }
    else if (what === "stack") zoomTo(byId.get(id)?.group ?? "", id);
    else openObject(id, hit.at);
  };
  // #endregion

  // #region scene
  const shownAs = level === "mid" ? folded(objects, links) : null;
  const stacks = new Map<string, typeof objects>(); // card -> what is folded into it, itself included
  if (shownAs) for (const o of objects) { const up = shownAs.get(o.id) ?? o.id; stacks.set(up, [...(stacks.get(up) ?? []), o]); }
  // where an object is drawn: its own place, else the card it is folded into, else its hub
  const placeOf = (id: string): { id: string; centre: Point; size: Size } | null => {
    const o = byId.get(id);
    if (!o || (level === "mid" && o.group && !kindOf(o.kind).mid)) return null; // not drawn here: no wire to it
    const own = o.group ? id : null, up = own && level !== "far" ? shownAs?.get(id) ?? id : null;
    const spot = up ? (drag?.id === up ? drag : laid.at.get(up)) : undefined, look = up ? lookAt(byId.get(up)!, level) : null;
    if (up && spot && look) return { id: up, centre: { x: spot.x + look.w / 2, y: spot.y + look.h / 2 }, size: { w: look.w, h: look.h } };
    const hubId = o.group ?? o.id, hub = laid.hubs.get(hubId);
    return hub ? { id: hubId, centre: { x: hub.x, y: hub.y }, size: level === "far" ? { w: 0, h: 0 } : hubSize(byId.get(hubId) ?? o) } : null;
  };
  // A wire between two places, bowed the same way whichever direction is drawn.
  const wirePath = (a: NonNullable<ReturnType<typeof placeOf>>, b: typeof a, back: boolean): string => {
    if (level === "far") {
      const disc = (p: typeof a): Disc => ({ ...p.centre, r: nodeRadius((members.get(p.id) ?? []).filter((o) => !o.dim).length) * 0.6 });
      return discCurve(disc(a), disc(b), back).d;
    }
    const box = { w: Math.min(a.size.w, b.size.w), h: Math.min(a.size.h, b.size.h) }, top = (p: typeof a) => ({ x: p.centre.x - box.w / 2, y: p.centre.y - box.h / 2 });
    return messageCurve(top(a), top(b), back, box).d;
  };
  // the lines for a list of events: between what is drawn at this level
  const linesOf = (events: MapEvent[]) => {
    const mapped = events.flatMap((e) => { const a = placeOf(e.from), b = placeOf(e.to); return a && b ? [{ ...e, from: a.id, to: b.id }] : []; });
    return wires(mapped).flatMap((w) => { const a = placeOf(w.a), b = placeOf(w.b); return a && b ? [{ ...w, d: wirePath(a, b, w.back) }] : []; });
  };
  const messages = data ? linesOf(data.events) : [];

  const items = level === "far" ? [] : objects.flatMap((o) => {
    const look = o.group ? lookAt(o, level) : null, spot = drag?.id === o.id ? drag : laid.at.get(o.id);
    return look && spot ? [{ o, look, spot }] : [];
  });
  const drawn = new Set(items.map((i) => i.o.id));
  // each object's line to what holds it, and any stronger tie that crosses projects
  const top = level === "far" ? new Map() : topLinks(links.filter((l) => drawn.has(l.to) && (drawn.has(l.from) || byId.get(l.to)?.group === l.from)));
  const hubWires = links.filter((l) => byId.has(l.from) && byId.has(l.to) && !byId.get(l.from)!.group && !byId.get(l.to)!.group);
  const ties = level === "far" ? hubWires : [...hubWires, ...top.values(), ...links.filter((l) => !linkOf(l.kind).faint && drawn.has(l.from) && drawn.has(l.to) && top.get(l.to)?.from !== l.from)];
  const tiePath = (from: string, to: string) => {
    const a = placeOf(from), b = placeOf(to);
    if (!a || !b) return "";
    const mx = (a.centre.x + b.centre.x) / 2 - (b.centre.y - a.centre.y) * 0.06, my = (a.centre.y + b.centre.y) / 2 + (b.centre.x - a.centre.x) * 0.06;
    return `M${a.centre.x} ${a.centre.y}Q${mx} ${my} ${b.centre.x} ${b.centre.y}`;
  };
  // a branch just merged: how far it is from the branch that took it
  const mergedInto = new Map((data?.events ?? []).flatMap((e): [string, Point][] => {
    const a = e.kind === "merge" && data!.now - e.ts < MERGE_SHOWN_MS ? placeOf(e.from) : null, b = a ? placeOf(e.to) : null;
    return a && b ? [[e.from, { x: b.centre.x - a.centre.x, y: b.centre.y - a.centre.y }]] : [];
  }));
  const composing = composer ? byId.get(composer) : undefined;
  const lit = focus ? neighbours(focus, [...links.filter((l) => !linkOf(l.kind).faint), ...(data?.events ?? [])]) : null;
  const hover = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse" || gesture.current) return;
    if (e.type === "pointerleave") { setFocus(null); return; } // off the map: everything readable again
    const tap = (e.target as Element).closest("[data-tap]")?.getAttribute("data-tap");
    setFocus(tap?.startsWith("object:") ? tap.slice("object:".length) : null);
  };
  // #region going to an object named from outside
  const hits = matching(objects, query);
  const wanted = useRef<{ id: string; n: number } | null>(null), took = useRef({ go: 0, enter });
  const [went, setWent] = useState(0);
  useEffect(() => {
    if (!goTo || goTo.n === took.current.go) return;
    took.current.go = goTo.n; wanted.current = goTo; setWent(goTo.n);
    if (hidden.has("agents")) toggle("agents");
  }, [goTo]);
  useEffect(() => {
    if (enter === took.current.enter) return;
    took.current.enter = enter;
    if (hits[0]) { wanted.current = { id: hits[0], n: enter }; setWent((n) => n + 1); }
  }, [enter]);
  useEffect(() => {
    const want = wanted.current;
    if (!want || !data || !laid.hubs.size) return;
    const o = objects.find((x) => x.id === want.id || (x.open?.chat === want.id && !x.open.artifact));
    if (!o) { if (asked !== want.id) setAsked(want.id); return; }
    wanted.current = null;
    lastAwake.set(o.id, data.now); // shown as a window or card while looked at
    if (o.group) zoomTo(o.group, o.id); else zoomTo(o.id);
    setFound(o.id);
  }, [went, data, laid]);
  useEffect(() => {
    if (!found) return;
    const t = setTimeout(() => setFound(null), FOUND_MS);
    return () => clearTimeout(t);
  }, [found]);
  const marked = new Set([...hits, ...(found ? [found] : [])]);
  // #endregion

  // #region light: what the canvas draws under the nodes
  useLayoutEffect(() => {
    if (!fx.current) return;
    const spots = new Map<string, Point>(), lights: Light[] = [], halos: Halo[] = [], wiresNow: Wire[] = [], covers: Cover[] = [];
    // near by, a long wire between two projects shows its ends only, unless one of them is pointed at
    const groupOf = (id: string) => byId.get(id)?.group ?? id;
    const stubbed = (a: string, b: string) => level === "near" && groupOf(a) !== groupOf(b) && ![a, b].some((id) => id === focus || marked.has(id));
    const active = new Map<string, number>(); // how much is going on at each object: its wires are brighter there
    for (const o of objects) if (o.status === "busy" || o.status === "waiting") active.set(o.id, 1);
    for (const p of pulses) for (const id of [p.event.from, p.event.to]) active.set(id, 1);
    const ringOf = (id: string, status: MapStatus | undefined) => (marked.has(id) ? "found" as const : status === "waiting" || status === "ready" ? status : undefined);
    const tintVar = (hub: string) => `--cm-p${tintOf(hub)}`;
    for (const h of hubs) {
      const hub = laid.hubs.get(h.id);
      if (!hub) continue;
      const urgent = hubState.get(h.id)!.urgent, lively = (members.get(h.id) ?? []).some((o) => active.has(o.id)) || active.has(h.id);
      const tint = urgent === "waiting" ? "#a78bfa" : tintVar(h.id), ring = ringOf(h.id, urgent ?? undefined);
      spots.set(h.id, { x: hub.x, y: hub.y });
      lights.push({ x: hub.x, y: hub.y, r: hub.r, tint: tintVar(h.id), power: urgent === "off" ? 0.07 : lively ? 0.24 : 0.14 });
      const far = level === "far", look = kindOf(h.kind)[level], grow = look ? look.grow[0] + (look.grow[1] - look.grow[0]) * h.weight : 1;
      const r = far ? nodeRadius((members.get(h.id) ?? []).filter((o) => !o.dim).length) * grow : (look?.disc ?? 84) / 2;
      const y = far ? hub.y : hub.y - hubSize(h).h / 2 + r + 4;
      halos.push({ id: h.id, x: hub.x, y, rx: r * 2.1, ry: r * 2.1, tint, power: urgent === "off" ? 0.12 : lively ? 0.6 : 0.36, ...(ring ? { ring } : {}) });
    }
    for (const { o, look, spot } of items) {
      const window_ = look.shape === "window", grow = look.grow[0] + (look.grow[1] - look.grow[0]) * o.weight, r = (look.disc * grow) / 2;
      const c = { x: spot.x + look.w / 2, y: window_ ? spot.y + look.h / 2 : spot.y + r + 4 };
      const lively = active.has(o.id), ring = ringOf(o.id, o.status);
      spots.set(o.id, { x: spot.x + look.w / 2, y: spot.y + look.h / 2 });
      if (window_) covers.push({ id: o.id, x: spot.x + (look.w * (1 - grow)) / 2, y: spot.y + (look.h * (1 - grow)) / 2, w: look.w * grow, h: look.h * grow });
      if (o.dim && !ring) continue;
      halos.push({ id: o.id, x: c.x, y: c.y, rx: window_ ? look.w * 0.75 : r * 2.3, ry: window_ ? look.h * 0.8 : r * 2.3, tint: o.status === "waiting" ? "#a78bfa" : tintVar(o.group!), power: (lively ? 0.55 : 0.12 + o.weight * 0.25) * (window_ ? 0.6 : 1), ...(ring ? { ring } : {}) });
    }
    const dimmed = (a: string, b: string, alpha: number) => (!focus ? alpha : a === focus || b === focus ? 0.9 : alpha * 0.15);
    for (const l of ties) {
      const curve = parseCurve(tiePath(l.from, l.to)), a = placeOf(l.from), b = placeOf(l.to);
      if (!curve || !a || !b) continue;
      const base = linkOf(l.kind).faint ? 0.1 : 0.18, at = (id: string) => dimmed(l.from, l.to, base * (active.has(id) ? 2 : 1));
      wiresNow.push({ from: a.id, to: b.id, curve, tint: tintVar(byId.get(l.to)?.group ?? l.to), alphaA: at(l.from), alphaB: at(l.to), width: l.from === focus || l.to === focus ? 2 : 1.1, stub: stubbed(l.from, l.to) });
    }
    for (const m of messages) {
      // a message's wire stays a minute, then only shows while one of its ends is pointed at
      const curve = parseCurve(m.d), age = data ? data.now - m.ts : HELD_MS, alpha = dimmed(m.a, m.b, 0.14 * Math.max(0, 1 - age / HELD_MS));
      if (curve && alpha > 0.01) wiresNow.push({ from: m.back ? m.b : m.a, to: m.back ? m.a : m.b, curve, tint: "--accent", alphaA: alpha, alphaB: alpha, width: 1.1, stub: stubbed(m.a, m.b) });
    }
    const tintOfKind: Record<string, string> = { read: "--cm-p4", merge: "--cm-p2", write: "--accent" };
    const sparks = pulses.flatMap((p): Spark[] => {
      const a = placeOf(p.event.from), b = placeOf(p.event.to);
      if (!a || !b) return [];
      const still = { a: a.centre, b: a.centre, c: a.centre }, curve = a.id === b.id ? still : parseCurve(wirePath(a, b, false));
      return curve ? [{ key: p.key, from: a.id, to: b.id, curve, born: p.born, tint: tintOfKind[p.event.kind] ?? "--accent", stub: stubbed(p.event.from, p.event.to) }] : [];
    });
    fx.current.scene({ lights, wires: wiresNow, halos, sparks, covers, spots });
  });
  // #endregion

  // #endregion

  // a project's own node, from the mid level on
  const hubNode = (h: (typeof hubs)[number], hub: Disc) => {
    const state = hubState.get(h.id)!.urgent, look = kindOf(h.kind).mid;
    return (
      <div key={h.id} data-drift={h.id} className={"cm-slot" + (marked.has(h.id) ? " found" : "")} style={{ transform: `translate(${hub.x - hubSize(h).w / 2}px, ${hub.y - hubSize(h).h / 2}px)`, width: hubSize(h).w, height: hubSize(h).h, zIndex: 15, ...tint(h.id) } as React.CSSProperties}>
        <div className={`cm-item cm-node cm-hub ${state}`} data-tap={"hub:" + h.id} role="button" tabIndex={0} aria-label={h.label} onKeyDown={(e) => { if (e.key === "Enter") zoomTo(h.id); }}>
          <Pill status={state} />
          <Disc_ object={h} size={look?.disc ?? 0} load={h.load} />
          <span className="cm-name">{h.label}</span>
          {kindOf(h.kind).rows && !!h.detail?.rows?.length && <span className="cm-rows">{h.detail.rows.map((r) => <span key={r.label}>{r.label} <b>{r.value}</b></span>)}</span>}
        </div>
      </div>
    );
  };
  return (
    // the app's own swipe (sidebar in and out) does not reach the map
    <Marks.Provider value={markOf}>
    <div className={`cm-root ${level}${focus ? " focusing" : ""}`} role="region" aria-label="Map" onTouchStart={(e) => e.stopPropagation()}>
      <div ref={stageRef} className="cm-stage" onPointerOver={hover} onPointerLeave={hover} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd} onClick={onClick}>
        <canvas ref={canvasRef} className="cm-fx" aria-hidden />
        <div ref={worldRef} className="cm-world">
          {level === "far" && hubs.map((h) => {
            const hub = laid.hubs.get(h.id);
            if (!hub) return null;
            const state = hubState.get(h.id)!.urgent, look = kindOf(h.kind).far, grow = look ? look.grow[0] + (look.grow[1] - look.grow[0]) * h.weight : 1;
            const d = 2 * nodeRadius((members.get(h.id) ?? []).filter((o) => !o.dim).length) * grow;
            return (
              <div key={h.id} data-drift={h.id} className={`cm-star ${state}${marked.has(h.id) ? " found" : ""}`} style={{ transform: `translate(${hub.x}px, ${hub.y}px)`, ...tint(h.id), "--w": h.weight } as React.CSSProperties}>
                <div className="cm-glow" style={{ width: d, height: d }} data-tap={"node:" + h.id} role="button" tabIndex={0} aria-label={h.label} onKeyDown={(e) => { if (e.key === "Enter") zoomTo(h.id); }}>
                  <Disc_ object={h} size={Math.round(d * 0.62)} load={h.load} />
                </div>
                <span className="cm-star-pill" style={{ top: -d / 2 }}><Pill status={state} /></span>
                <span className="cm-star-label" style={{ top: d * 0.34 }} data-tap={"node:" + h.id}>{h.label}</span>
              </div>
            );
          })}
          {items.map(({ o, look, spot }) => {
            const folded_ = stacks.get(o.id) ?? [o], parent = top.get(o.id)?.from, from = placeOf(parent && drawn.has(parent) ? parent : o.group!);
            return <Item key={o.id} object={o} look={look} at={spot} from={from?.centre ?? null} still={drag?.id === o.id} weight={o.weight} stack={folded_.length > 1} lit={!!lit?.has(o.id)}
              status={mostUrgent(folded_.map((x) => x.status))} label={o.sub ?? (level === "near" ? kindOf(o.kind).title ?? "" : "")}
              into={mergedInto.get(o.id)} found={marked.has(o.id)} onTap={() => openObject(o.id, { x: 0, y: 0 })} />;
          })}
          {level !== "far" && hubs.map((h) => { const hub = laid.hubs.get(h.id); return hub ? hubNode(h, hub) : null; })}
        </div>
      </div>
      {here && byId.get(here) && (
        <div className={`cm-title here ${hubState.get(here)?.urgent ?? "off"}`} style={tint(here) as React.CSSProperties}>
          <span>{byId.get(here)!.label}</span>
        </div>
      )}
      {note && (
        <div className="cm-note" style={{ left: Math.max(8, Math.min(note.x, size.w - 288)), top: Math.max(8, Math.min(note.y + 12, size.h - 180)) }}>
          {note.rows.map((r) => <React.Fragment key={r.label}><strong>{r.label}</strong>{r.value && <p>{r.value}</p>}</React.Fragment>)}
        </div>
      )}
      <button className="icon-btn cm-menu" onClick={onMenu} aria-label="Menu">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
      </button>
      {error ? <div className="cm-state err">Map failed: {error}</div> : data && !data.objects.some((o) => o.open) && <div className="cm-state">No chats</div>}
      <div className="cm-layers">
        {LAYERS.map((l) => <button key={l.id} type="button" className={hidden.has(l.id) ? "" : "on"} aria-pressed={!hidden.has(l.id)} onClick={() => toggle(l.id)}>{l.label}</button>)}
      </div>
      {data && (
        <div className="cm-pills">
          <span>Chats {objects.filter((o) => o.open && !o.open.artifact && !o.dim).length}</span>
          <span>Messages {data.events.filter((e) => !WORK_EVENTS.has(e.kind)).length}</span>
        </div>
      )}
      {composing && <Composer key={composing.id} circle={kindOf(composing.kind).compose!(composing.id)} name={composing.label} now={data!.now} start={onStart} onStarted={pull} onClose={() => setComposer(null)} />}
    </div>
    </Marks.Provider>
  );
}
