// The chat map: project circles on a surface to drag and zoom. Zooming in opens them: a disc per circle,
// then its live chats as a tree with the messages between them, then each chat's last lines in a window,
// its past chats and memory notes around them. A "+" on a circle starts a chat in it.
// Loaded on demand (React.lazy in main.tsx). Data: GET /app/api/chat-map, asked again while it is open.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  CARD_H, CARD_W, CHIP_H, CHIP_W, K_MID, K_NEAR, MID_H, PAD,
  ageOpacity, between, boundsOf, carryKeys, chatLabel, chipKey, discCurve, discRect, fitRect, foldTree, layoutMap, levelFor, links, messageCurve,
  causeOf, mostUrgent, newEdges, noteKey, familyPath, statusOf, zoomAt,
  type Disc, type Level, type MapData, type MapEdge, type MapLayout, type MapNode, type MapNote, type MapTail, type Point, type Rect, type Size, type Status, type TailLine, type View,
} from "./chatmap-layout";

const PULSE_MS = 600, FLASH_MS = 1200, POLL_MS = 4000, TAIL_MS = 1500, TAP_PX = 6, DOUBLE_MS = 350, DOUBLE_PX = 30, FLY_MS = 250;
const PHASES: Record<string, string> = { starting: "Starting", waiting: "Sent", thinking: "Thinking", writing: "Writing", tool: "Tool", retrying: "Retrying", limited: "Rate limited", compacting: "Compacting" };

function useChatMap(tails: boolean): { data: MapData | null; error: string | null; pull: () => void } {
  const [data, setData] = useState<MapData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pullRef = useRef<() => void>(() => {});
  useEffect(() => {
    let dead = false, busy = false, again = false;
    const pull = async () => {
      if (busy) { again = true; return; }
      busy = true;
      try {
        const r = await fetch("/app/api/chat-map" + (tails ? "?tails=1" : ""));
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
  }, [tails]);
  return { data, error, pull: useCallback(() => pullRef.current(), []) };
}

// #region scene parts
const PhaseLine = ({ tail, status }: { tail: MapTail; status: Status }) => {
  if (status === "waiting") return <div className="cm-phase waiting">Waiting</div>;
  const phase = PHASES[tail.phase];
  return <div className="cm-phase">{phase ? phase + (tail.detail ? ` · ${tail.detail}` : "") : ""}</div>;
};

// A live chat's last lines, newest at the bottom; a line that is new slides in.
function Lines({ lines }: { lines: string[] }) {
  const kept = useRef<TailLine[]>([]);
  const keyed = useMemo(() => (kept.current = carryKeys(kept.current, lines)), [lines.join("\n")]);
  return <div className="cm-lines">{keyed.map((l) => <div key={l.key} className="cm-line">{l.text}</div>)}</div>;
}

type CardProps = { node: MapNode; at: Point; level: Level; status: Status; stack: boolean; model: string; still: boolean; onOpen: (id: string) => void };
function Card({ node, at, level, status, stack, model, still, onOpen }: CardProps) {
  const near = level === "near", label = chatLabel(node);
  return (
    <div className={`cm-card ${status}${node.typed ? " typed" : ""}${stack ? " stack" : ""}${near ? " window" : ""}${still ? " still" : ""}`}
      style={{ transform: `translate(${at.x}px, ${at.y}px)`, width: CARD_W, height: near ? CARD_H : MID_H }}
      data-tap={(stack ? "stack:" : "chat:") + node.id} data-drag={near ? undefined : node.id} role="button" tabIndex={0} aria-label={label} title={node.title}
      onKeyDown={(e) => { if (e.key === "Enter") onOpen(node.id); }}>
      <div className="cm-head" data-drag={near ? node.id : undefined}>
        <span className="cm-dot" />
        <span className="cm-name">{label}</span>
        {model && <span className="cm-model">{model}</span>}
      </div>
      {near && node.tail && <><Lines lines={node.tail.lines} /><PhaseLine tail={node.tail} status={status} /></>}
    </div>
  );
}

const Chip = ({ at, tap, label, kind, status }: { at: Point; tap: string; label: string; kind: "past" | "note"; status?: Status }) => (
  <div className={`cm-chip ${kind}${status ? " " + status : ""}`} style={{ transform: `translate(${at.x}px, ${at.y}px)`, width: CHIP_W, height: CHIP_H }} data-tap={tap} role="button" tabIndex={0} title={label}>
    <span>{label}</span>
  </div>
);
// #endregion

// #region pulses
type Pulse = { key: string; edge: MapEdge };
// The messages now in flight on the map: each new one for FLASH_MS.
function usePulses(data: MapData | null): Pulse[] {
  const [pulses, setPulses] = useState<Pulse[]>([]);
  const seen = useRef<number | null>(null), timers = useRef(new Set<ReturnType<typeof setTimeout>>()), serial = useRef(0);
  useEffect(() => {
    if (!data) return;
    const next = newEdges(data.edges, seen.current, data.now);
    seen.current = next.seen;
    if (!next.fresh.length) return;
    const born = next.fresh.map((edge) => ({ key: String(++serial.current), edge }));
    setPulses((p) => [...p, ...born]);
    const t = setTimeout(() => { timers.current.delete(t); setPulses((p) => p.filter((x) => !born.includes(x))); }, FLASH_MS);
    timers.current.add(t);
  }, [data]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  return pulses;
}
// The line lights up and one dot runs from the sender to the receiver. SMIL counts from the document's
// start, so the run is begun by hand.
const Flight = ({ d }: { d: string }) => (
  <g>
    <path className="cm-flash" d={d} />
    <circle className="cm-travel" r={5}>
      <animateMotion ref={(el: SVGAnimationElement | null) => el?.beginElement()} begin="indefinite" dur={`${PULSE_MS}ms`} fill="freeze" path={d} />
    </circle>
  </g>
);
// #endregion

// #region composer
// `now`: the server's clock, so a result of this chat counts as unread from here. null: started; else the reason.
export type StartInCircle = (text: string, circle: string, now: number) => Promise<string | null>;
let draft = { circle: "", text: "" }; // kept when the map closes on the way to a chat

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
        <span>{name}</span>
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

// What the pointers are doing: one drags the scene or a card, two pinch.
type Gesture = { at: Map<number, Point>; node: string | null; start: Point; origin: Point; moved: boolean; pinched: boolean };
type Props = {
  onClose: () => void; onOpen: (id: string, mtime?: number) => void; onStart: StartInCircle; modelName: (model: string) => string;
  unread: (id: string, mtime: number) => boolean; // the sidebar's definition
};

export default function ChatMapOverlay({ onClose, onOpen, onStart, modelName, unread }: Props) {
  const [level, setLevel] = useState<Level>("far");
  const { data, error, pull } = useChatMap(level === "near");
  const pulses = usePulses(data);
  const rootRef = useRef<HTMLDivElement>(null), stageRef = useRef<HTMLDivElement>(null), worldRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size>(() => ({ w: window.innerWidth, h: window.innerHeight }));
  const view = useRef<View>({ x: 0, y: 0, k: 1 });
  const levelRef = useRef<Level | null>(null);
  const flight = useRef(0);
  const [dragged, setDragged] = useState<Map<string, Point & { circle: string }>>(new Map()); // offsets from the laid out place
  const [composer, setComposer] = useState<string | null>(null); // the circle a new chat is being written for
  const [note, setNote] = useState<(MapNote & Point) | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const tapped = useRef<{ tap: string; at: Point } | null>(null);
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [here, setHere] = useState<string | null>(null); // the circle the screen is in, while its title is off it
  const places = useRef<{ laid: MapLayout; size: Size } | null>(null);

  // #region camera: the world is moved on the element itself, so that a pan renders nothing
  const show = useCallback((v: View) => {
    const world = worldRef.current;
    if (!world) return;
    if (v.k !== view.current.k || !levelRef.current) {
      world.style.setProperty("--u", String(1 / v.k));
      const next = levelFor(v.k, levelRef.current);
      if (next !== levelRef.current) { levelRef.current = next; setLevel(next); }
    }
    view.current = v;
    const now = places.current;
    if (now) {
      const x = v.x + now.size.w / 2 / v.k, y = v.y + now.size.h / 2 / v.k;
      const inside = [...now.laid.circles].find(([, c]) => Math.hypot(c.x - x, c.y - y) < c.r);
      setHere(inside && levelRef.current !== "far" && (inside[1].y - inside[1].r - v.y) * v.k < 30 ? inside[0] : null);
    }
    world.style.transform = `translate(${-v.x * v.k}px, ${-v.y * v.k}px) scale(${v.k})`;
  }, []);
  const halt = useCallback(() => cancelAnimationFrame(flight.current), []);
  const fly = useCallback((to: View) => {
    halt();
    const from = view.current, began = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - began) / FLY_MS));
      show(between(from, to, 1 - (1 - t) ** 3, size));
      if (t < 1) flight.current = requestAnimationFrame(step);
    };
    flight.current = requestAnimationFrame(step);
  }, [halt, show, size]);
  useEffect(() => halt, [halt]);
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
      if (note) setNote(null); else if (composer) setComposer(null); else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, note, composer]);
  // wheel and trackpad pinch: a native listener, React's cannot stop the page from zooming
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      halt(); setNote(null); moved.current = true;
      const r = el.getBoundingClientRect(), step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      show(zoomAt(view.current, e.clientX - r.left, e.clientY - r.top, Math.exp(-step * (e.ctrlKey ? 0.01 : 0.0015))));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [halt, show]);

  // #region layout
  const nodes = data?.nodes ?? [], circles = data?.circles ?? [];
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [data]);
  // which circles go to the middle is settled when the map opens: a chat turning busy later moves nothing
  const hot = useRef<Map<string, number> | null>(null);
  if (data && !hot.current) {
    hot.current = new Map();
    for (const n of data.nodes) if (n.open) hot.current.set(n.circle, Math.max(hot.current.get(n.circle) ?? 0, n.busy || n.waiting ? 2 : 1));
  }
  const tall = size.h > size.w;
  const shape = data ? [...nodes.map((n) => `${n.id}<${n.parent ?? ""}@${n.circle}${n.past ? "p" : ""}`).sort(), ...circles.map((c) => `${c.id}:${c.notes.map((n) => n.file).join()}`)].join(" ") : "";
  const laid: MapLayout = useMemo(() => {
    const sorted = [...nodes].sort((a, b) => (a.past ? (b.past ? (b.mtime ?? 0) - (a.mtime ?? 0) : 1) : b.past ? -1 : a.name.localeCompare(b.name) || a.id.localeCompare(b.id)));
    return layoutMap(circles, sorted, hot.current ?? new Map(), size);
  }, [shape, tall]);
  const world = useMemo(() => boundsOf([...laid.circles.values()].map(discRect)), [laid]);
  const fitted = useRef<boolean | null>(null); // the screen's shape the view was last fitted to
  const moved = useRef(false); // a person moved the view: until then it follows the whole map
  const before = useRef<MapLayout | null>(null);
  useLayoutEffect(() => {
    places.current = { laid, size };
    if (!laid.circles.size) return;
    const old = before.current;
    before.current = laid;
    if (fitted.current !== tall || !moved.current) { fitted.current = tall; halt(); show(fitRect(world, size)); return; }
    if (!old || old === laid) return;
    // circles grew or came: the one in the middle of the screen stays where it is on the screen
    const v = view.current, mid = { x: v.x + size.w / 2 / v.k, y: v.y + size.h / 2 / v.k };
    let best: { d: number; dx: number; dy: number } | null = null;
    for (const [id, c] of old.circles) {
      const now = laid.circles.get(id), d = Math.hypot(c.x - mid.x, c.y - mid.y) - c.r;
      if (now && (!best || d < best.d)) best = { d, dx: now.x - c.x, dy: now.y - c.y };
    }
    if (best && (best.dx || best.dy)) { halt(); show({ ...v, x: v.x + best.dx, y: v.y + best.dy }); }
  }, [laid, size.w, size.h]);

  const at = useMemo(() => new Map([...laid.nodes].map(([id, p]) => {
    const d = dragged.get(id);
    return [id, d && d.circle === byId.get(id)?.circle ? { x: p.x + d.x, y: p.y + d.y } : p];
  })), [laid, dragged, byId]);

  // the live chats of each circle, and at the mid level the card that stands for each
  const live = useMemo(() => nodes.filter((n) => !n.past), [data]);
  const shownAs = useMemo(() => {
    const out = new Map<string, string>();
    for (const c of circles) {
      const mine = live.filter((n) => n.circle === c.id);
      for (const [id, up] of level === "mid" ? foldTree(mine) : mine.map((n) => [n.id, n.id])) out.set(id, up);
    }
    return out;
  }, [data, level]);
  const stacks = useMemo(() => {
    const out = new Map<string, string[]>(); // card -> the chats folded into it, itself included
    for (const [id, up] of shownAs) out.set(up, [...(out.get(up) ?? []), id]);
    return out;
  }, [shownAs]);
  // recomputed each render: a read marker changes without new data
  const status = new Map(nodes.map((n) => [n.id, statusOf(n, unread)]));
  const stateOf = (id: string): Status => status.get(id) ?? "closed";
  const circleState = new Map(circles.map((c) => {
    const mine = nodes.filter((n) => n.circle === c.id);
    return [c.id, { urgent: mostUrgent(mine.map((n) => stateOf(n.id))), cause: causeOf(mine.map((n) => ({ id: n.id, past: n.past, mtime: n.mtime, status: stateOf(n.id) }))) }];
  }));
  const open = (id: string) => onOpen(id, byId.get(id)?.mtime);
  // #endregion

  // #region pointers
  const local = (e: React.PointerEvent): Point => { const r = stageRef.current!.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    tapped.current = null;
    const target = e.target as Element;
    if (target.closest("button")) return; // the "+" takes its own click
    halt(); setNote(null);
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = local(e), g = gesture.current;
    if (g) { g.at.set(e.pointerId, p); g.pinched = true; g.node = null; setDragging(null); return; }
    const node = target.closest("[data-drag]")?.getAttribute("data-drag") ?? null;
    gesture.current = { at: new Map([[e.pointerId, p]]), node, start: p, origin: (node && dragged.get(node)) || { x: 0, y: 0 }, moved: false, pinched: false };
    const tap = target.closest("[data-tap]")?.getAttribute("data-tap");
    if (tap) tapped.current = { tap, at: p };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const g = gesture.current, was = g?.at.get(e.pointerId);
    if (!g || !was) return;
    const p = local(e), v = view.current;
    if (g.at.size > 1) {
      moved.current = true;
      const other = [...g.at].find(([id]) => id !== e.pointerId)![1];
      const d0 = Math.hypot(was.x - other.x, was.y - other.y), d1 = Math.hypot(p.x - other.x, p.y - other.y);
      const from = { x: (was.x + other.x) / 2, y: (was.y + other.y) / 2 }, to = { x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 };
      g.at.set(e.pointerId, p);
      show(zoomAt({ ...v, x: v.x - (to.x - from.x) / v.k, y: v.y - (to.y - from.y) / v.k }, to.x, to.y, d0 > 0 ? d1 / d0 : 1));
      return;
    }
    if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) < TAP_PX) return;
    const from = g.moved ? was : g.start;
    g.moved = true;
    if (!g.node) moved.current = true;
    g.at.set(e.pointerId, p);
    const id = g.node, circle = id ? byId.get(id)?.circle : undefined;
    if (id && circle) {
      setDragging(id);
      setDragged((d) => new Map(d).set(id, { circle, x: g.origin.x + (p.x - g.start.x) / v.k, y: g.origin.y + (p.y - g.start.y) / v.k }));
    } else show({ ...v, x: v.x - (p.x - from.x) / v.k, y: v.y - (p.y - from.y) / v.k });
  };
  const onPointerEnd = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g?.at.delete(e.pointerId) || g.at.size) return;
    gesture.current = null;
    setDragging(null);
    if (e.type !== "pointerup" || g.moved || g.pinched) { lastTap.current = null; tapped.current = null; return; }
    if (tapped.current) { lastTap.current = null; return; }
    const p = local(e), last = lastTap.current, t = e.timeStamp;
    if (last && t - last.t < DOUBLE_MS && Math.hypot(p.x - last.x, p.y - last.y) < DOUBLE_PX) { lastTap.current = null; moved.current = false; fly(fitRect(world, size)); }
    else lastTap.current = { t, x: p.x, y: p.y };
  };
  // Acted on the click, not on the lifted finger: else the click that follows lands on what opens.
  const onClick = () => {
    const hit = tapped.current;
    tapped.current = null;
    if (!hit) return;
    moved.current = true;
    const [kind, id] = [hit.tap.slice(0, hit.tap.indexOf(":")), hit.tap.slice(hit.tap.indexOf(":") + 1)];
    if (kind === "chat") open(id);
    else if (kind === "disc") {
      // to the circle's chats, else the circle; more than fits shows its top
      const c = laid.circles.get(id);
      if (!c) return;
      const cause = circleState.get(id)?.cause;
      const spot = cause ? (cause.past ? laid.chips.get(chipKey(cause.id)) : at.get(cause.id)) : undefined;
      if (cause && spot) { fly(fitRect({ ...spot, w: cause.past ? CHIP_W : CARD_W, h: cause.past ? CHIP_H : CARD_H }, size, K_NEAR + 0.05, 1)); return; }
      const mine = live.flatMap((n) => { const p = n.circle === id ? laid.nodes.get(n.id) : undefined; return p ? [{ ...p, w: CARD_W, h: CARD_H }] : []; });
      const to = mine.length ? boundsOf(mine) : discRect(c), v = fitRect(to, size, K_MID + 0.15, K_NEAR - 0.1);
      fly(to.h * v.k > size.h - PAD.top - PAD.bottom ? { ...v, y: to.y - PAD.top / v.k } : v);
    } else if (kind === "stack") {
      const members = (stacks.get(id) ?? []).flatMap((m) => { const p = at.get(m); return p ? [{ ...p, w: CARD_W, h: CARD_H }] : []; });
      const head = at.get(id);
      if (!head) return;
      const all: Rect = boundsOf(members), whole = fitRect(all, size, 0, 1).k >= K_NEAR;
      fly(fitRect(whole ? all : { ...head, w: CARD_W, h: CARD_H }, size, K_NEAR + 0.05, 1));
    } else {
      const found = circles.flatMap((c) => c.notes).find((n) => n.file === id);
      if (found) setNote({ ...found, ...hit.at });
    }
  };
  // #endregion

  // #region scene
  const cardH = level === "near" ? CARD_H : MID_H;
  // The lines for a list of messages at this level: circle to circle at far, else to the card shown for each chat.
  const linesOf = (edges: MapEdge[]) => {
    const end = (id: string) => (level === "far" ? byId.get(id)?.circle : shownAs.get(id));
    const mapped = edges.flatMap((e) => { const from = end(e.from), to = end(e.to); return from && to ? [{ ...e, from, to }] : []; });
    return links(mapped).flatMap((l) => {
      if (level === "far") {
        const a = laid.circles.get(l.a), b = laid.circles.get(l.b);
        return a && b ? [{ ...l, ...discCurve(a, b, l.back) }] : [];
      }
      const a = at.get(l.a), b = at.get(l.b);
      return a && b ? [{ ...l, ...messageCurve(a, b, l.back, { w: CARD_W, h: cardH }) }] : [];
    });
  };
  const lines = data ? linesOf(data.edges) : [];
  const flights = pulses.flatMap((p) => linesOf([p.edge]).map((l) => ({ key: p.key, d: l.d })));
  const cards = level === "far" ? [] : [...stacks.keys()].flatMap((id) => { const n = byId.get(id), p = at.get(id); return n && p ? [{ n, p }] : []; });
  const families = new Map<string, Point[]>(); // starter -> where its chats stand, within one circle
  for (const { n, p } of cards) if (n.parent && byId.get(n.parent)?.circle === n.circle) families.set(n.parent, [...(families.get(n.parent) ?? []), p]);

  const disc = (id: string, name: string, c: Disc) => (
    <div key={id} className={`cm-disc ${circleState.get(id)?.urgent ?? "closed"}`} style={{ transform: `translate(${c.x - c.r}px, ${c.y - c.r}px)`, width: 2 * c.r, height: 2 * c.r }}
      data-tap={"disc:" + id} role="button" tabIndex={0} aria-label={name}>
      <span className="cm-disc-label" style={{ maxWidth: `calc(${2 * c.r}px / var(--u))` }}>
        {["busy", "ready", "waiting"].includes(circleState.get(id)?.urgent ?? "") && <span className="cm-dot" />}
        {name}
      </span>
    </div>
  );
  // #endregion

  return (
    // the app's own swipe (sidebar in and out) does not reach the map
    <div ref={rootRef} className={`cm-root ${level}`} role="dialog" aria-label="Map" onTouchStart={(e) => e.stopPropagation()}>
      <div ref={stageRef} className="cm-stage" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd} onClick={onClick}>
        <div ref={worldRef} className="cm-world">
          {circles.map((c) => {
            const d = laid.circles.get(c.id);
            if (!d) return null;
            return level === "far" ? disc(c.id, c.name, d) : <div key={c.id} className={`cm-ring ${circleState.get(c.id)?.urgent ?? "closed"}`} style={{ transform: `translate(${d.x - d.r}px, ${d.y - d.r}px)`, width: 2 * d.r, height: 2 * d.r }} />;
          })}
          <svg className="cm-svg" width="1" height="1">
            <defs>
              <marker id="cm-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto">
                <path d="M0 0L8 4L0 8z" />
              </marker>
            </defs>
            {[...families].map(([id, children]) => {
              const up = at.get(id);
              return up ? <path key={id} className="cm-tree" d={familyPath(up, children, { w: CARD_W, h: cardH, gy: 40 })} /> : null;
            })}
            {data && lines.map((l) => <path key={l.key} className="cm-msg" d={l.d} opacity={ageOpacity(data.now - l.ts)} markerEnd="url(#cm-arrow)" />)}
            {flights.map((f) => <Flight key={f.key} d={f.d} />)}
          </svg>
          {level === "near" && circles.flatMap((c) => c.notes.map((n) => { const p = laid.chips.get(noteKey(n.file)); return p ? <Chip key={noteKey(n.file)} at={p} tap={"note:" + n.file} label={n.name} kind="note" /> : null; }))}
          {level !== "far" && nodes.map((n) => {
            // past chats show at the near level; one with a result nobody read shows from the mid level
            const p = n.past && (level === "near" || stateOf(n.id) === "ready") ? laid.chips.get(chipKey(n.id)) : undefined;
            return p ? <Chip key={chipKey(n.id)} at={p} tap={"chat:" + n.id} label={n.title} kind="past" status={stateOf(n.id) === "ready" ? "ready" : undefined} /> : null;
          })}
          {cards.map(({ n, p }) => {
            const members = stacks.get(n.id) ?? [n.id];
            return <Card key={n.id} node={n} at={p} level={level} stack={members.length > 1} still={dragging === n.id} onOpen={open}
              status={mostUrgent(members.map(stateOf))} model={n.model ? modelName(n.model) : ""} />;
          })}
          {level !== "far" && circles.map((c) => {
            const d = laid.circles.get(c.id);
            return d ? (
              <div key={c.id} className="cm-title" style={{ left: d.x, top: d.y - d.r, visibility: here === c.id ? "hidden" : undefined }}>
                <span>{c.name}</span>
                <button className="cm-plus" onClick={() => setComposer(c.id)} aria-label="New chat" title="New chat">+</button>
              </div>
            ) : null;
          })}
        </div>
      </div>
      {here && (
        <div className="cm-title here">
          <span>{circles.find((c) => c.id === here)?.name}</span>
          <button className="cm-plus" onClick={() => setComposer(here)} aria-label="New chat" title="New chat">+</button>
        </div>
      )}
      {note && (
        <div className="cm-note" style={{ left: Math.max(8, Math.min(note.x, size.w - 288)), top: Math.max(8, Math.min(note.y + 12, size.h - 180)) }}>
          <strong>{note.name}</strong>
          {note.description && <p>{note.description}</p>}
        </div>
      )}
      <button className="cm-close" onClick={onClose} aria-label="Close" title="Close">×</button>
      {error ? <div className="cm-state err">Map failed: {error}</div> : data && !nodes.length && <div className="cm-state">No chats</div>}
      {data && (
        <div className="cm-pills">
          <span>Chats {live.length}</span>
          <span>Messages {data.edges.length}</span>
        </div>
      )}
      {composer && <Composer key={composer} circle={composer} name={circles.find((c) => c.id === composer)?.name ?? composer} now={data?.now ?? Date.now()} start={onStart} onStarted={pull} onClose={() => setComposer(null)} />}
    </div>
  );
}
