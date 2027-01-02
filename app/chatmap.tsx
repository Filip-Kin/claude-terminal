// The map: everything Claude touches as objects, held together by links, with every interaction a pulse on
// a wire. A force-directed cluster to drag and zoom. There is one layout, everything fully open, and zoom is a
// smooth function over it (map-zoom.ts): from one glowing node per project, its chats come out along their
// wires, grow into windows with their last lines, and past chats and notes come out around them.
// Loaded on demand (React.lazy in main.tsx). Data: GET /app/api/chat-map, asked again while it is shown.
// Objects, links and events only (map-model.ts); what a kind looks like and does is map-kinds.ts's to say.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  hubSize, stackCount, awake, AWAKE_MS, relaid, between, fitScene, boundsOf, neighbours, carryKeys, causeOf, clustersFor, fitRect, keepIn, layoutGraph, lookAt, readPlaces, savePlaces, LAYOUT_ASPECT, slotOf, K_MIN, mostUrgent, newEvents,
  statusOf, topLinks, wires, zoomAt, slide, discRect, farRadius, INNER, PAD,
  type Disc, type GraphLayout, type Point, type Rect, type Settled, type Size, type TailLine, type View,
} from "./chatmap-layout";
import { DIAL_R, kindOf, linkOf, stackPlace, stackRadius, tintOf, type Look } from "./map-kinds";
import { Glyph, hasGlyph } from "./map-icons";
import { ProjectIcon, ProjectMark, retryIcons } from "./map-project-icon";
import { projectCssTint, projectFxTint } from "./map-icon-mask";
import { createFx, type Scene } from "./map-fx";
import { createGate, keepBeat, type Gate } from "./map-sleep";
import { Dial } from "./map-dial";
import { IO_R, IO_X, IO_Y, dialsOf, levelOf as loadLevel, percent, useOf } from "./map-gauge";
import { flyEnd, hitWire, wireKey, HIT_MOUSE, HIT_TOUCH, type Along, type EndName } from "./map-wires";
import { watchStack } from "./map-stack";
import { sideOf, tapEmpty, tapObject } from "./map-select";
import { partsOf, paint, arrange, createKeep, type Elements, type Here, type PaintHub, type PaintInput, type PaintItem, type PaintLink, type PaintSpark } from "./map-paint";
import { BLOOM, FORM, HUB_DISC, READ, REST_MS, boost, roles } from "./map-zoom";
import { BODY, FRAME, LABEL, createBuilt, levelOf, type Built } from "./map-built";
import { nextData, sameAnswer, type Answer } from "./map-share";
import { kept as unchanged, same } from "./same";
import { onlyPan, panned } from "./map-pan";
import { EASE_MS, createEase } from "./map-ease";
import { Say, SayContext, PanelOpen, canSay, Expand, type SayApi, type SayHere } from "./map-say";
import { loadDraft, pastedImages, saveDraft } from "./composer-store";
import { panToSee } from "./map-composer";
import type { PanelAt } from "./map-composer";
import { placeBox, titleSpot } from "./map-place";
import { tailSub, type Box } from "./map-labels";
import { useNoticed } from "./notices.ts";
import { pressed, joined, moved as moved_, lifted, wheelZooms, type Gesture } from "./map-gesture";
import { nextOf, queueOf, readsOf, track, type Asking } from "./map-attention";
import { holdsKind, hubUnder, itemObject, matching, noteRows, tapAction, TAP_MS, HOLD_MS, isTap, tapStep, titleOpens, chatOf, askOf, onlyNoticed, nearestDisc } from "./map-tap";
import { firstAim, zoomFloor, type Aim, type FirstHub } from "./map-first";
import { chatFocus, opens, panelFocus, parseSub, subFocus } from "./map-focus";
import { flowing, flowStarts } from "./map-flow";
import { cardSides, unsent, withShared, type Shared } from "./map-shared";
import { inUse, LAYERS, readHidden, saveHidden, withoutLayers } from "./map-layers";
import { CardContext, CardFace, type CardEnv } from "./map-pinned.tsx";
import { useArchived } from "./use-archive";
import { isClosed, nudge } from "./map-archive";
import { getRevealed, sources, watchRevealed } from "./launcher.ts";
import { WEIGHTS, type MapData, type MapEvent, type MapItem, type MapObject, type MapStatus } from "./map-model";

const TOP_BAR = 52, PILL_ROOM = 40; // the controls along the top; a pill over its window
const SENT_MS = 120_000, NARROW = 640, HELD_MS = 60_000, HOME_HUB = "project:home", FOUND_MS = 2500, POLL_MS = 4000, TAIL_MS = 1500, DOUBLE_MS = 350, DOUBLE_PX = 30, FLY_MS = 450, FLY_LEAST = 0.3, FLY_MOST = 2.4, SETTLE_MS = 450, ROW_K = 0.5, DEVICE_DOT = 22, NAME_ROOM = 60, FAR_K = 0.09, NARROW_FAR_K = 0.07, FAILS = 3, PLACES = "ct-map-places-3", PULSE_MS = 600, FLASH_MS = 3000, MERGE_SHOWN_MS = 8000, FADE_MS = 2000;

// the map as it is at a zoom, worked out once for each that is asked for
const arrangements = new WeakMap<PaintInput, Map<number, ReturnType<typeof arrange>>>();
function arranged(input: PaintInput, k: number): ReturnType<typeof arrange> {
  let had = arrangements.get(input);
  if (!had) arrangements.set(input, (had = new Map()));
  let out = had.get(k);
  if (!out) { if (had.size > 40) had.clear(); had.set(k, (out = arrange(input, k))); }
  return out;
}

// What the map was when it was last left (a chat opened from it, the list mode): it comes back as it was.
type Kept = { data: MapData; view: View; laid: GraphLayout; size: Size; fitted: boolean; moved: boolean; aim: Aim | null; whole: boolean };
let kept: Kept | null = null;
// The server's clock, set by every answer: an answer that says nothing new renders nothing.
const clock = { server: 0, at: 0 };
const serverNow = () => clock.server + (performance.now() - clock.at);
// the places every device shares (map-shared.ts); null until the server has said, and from one that cannot
let sharedPlaces: Shared | null = null, sending = false;
async function sendPlaces(places: Record<string, [number, number]>, then: () => void): Promise<void> {
  if (sending || !Object.keys(places).length) return;
  sending = true;
  try {
    const r = await fetch("/app/api/chat-map/places", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ places }) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = (await r.json()) as Shared;
    if (j.places) { sharedPlaces = j; then(); }
  } catch (e) { console.error("[chatmap] places not sent:", e); } // the next layout sends them
  finally { sending = false; }
}

function useMapData(tails: boolean, asked: string | null): { data: MapData | null; error: string | null; pull: () => void } {
  const [data, setData] = useState<MapData | null>(kept?.data ?? null);
  const [error, setError] = useState<string | null>(null);
  const pullRef = useRef<() => void>(() => {}), hadRef = useRef<MapData | null>(kept?.data ?? null);
  useEffect(() => {
    let dead = false, busy = false, again = false, failed = 0;
    let last: Answer | null = null;
    const pull = async () => {
      if (busy) { again = true; return; }
      busy = true;
      try {
        const q = new URLSearchParams({ ...(tails ? { tails: "1" } : {}), ...(asked ? { focus: asked } : {}), pv: String(sharedPlaces?.v ?? -1) }).toString();
        const r = await fetch("/app/api/chat-map?" + q);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const answer = sameAnswer(last, await r.text());
        if (dead) return;
        failed = 0;
        setError(null);
        // an answer that says what the last one said is not read again
        const had = hadRef.current;
        const { shared: told, ...j }: Partial<MapData> & { shared?: Shared } = answer.same && had ? {} : (JSON.parse(answer.text) as MapData & { shared?: Shared });
        const moved_ = !!told && told.v !== sharedPlaces?.v;
        if (told) sharedPlaces = told;
        last = answer;
        clock.server = answer.now; clock.at = performance.now();
        // what ages by the clock alone is timed where it is drawn (a window of a quiet chat)
        const out = nextData(had, answer.same && had ? null : (j as MapData), moved_);
        if (out !== had) { hadRef.current = out; setData(out); }
      } catch (e) {
        console.error("[chatmap] not loaded:", e);
        if (!dead && ++failed >= FAILS) setError((e as Error).message);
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
type Pulse = { key: string; event: MapEvent; born: number }; // born: performance.now() at which it leaves
// What is in flight on the wires: each new event for FLASH_MS.
function usePulses(data: MapData | null): { pulses: Pulse[]; last: ReadonlyMap<string, number> } {
  const [pulses, setPulses] = useState<Pulse[]>([]);
  const seen = useRef<number | null>(null), timers = useRef(new Set<ReturnType<typeof setTimeout>>()), serial = useRef(0);
  const last = useRef(new Map<string, number>());
  useEffect(() => {
    if (!data) return;
    const before = seen.current, next = newEvents(data.events, before, data.now);
    seen.current = next.seen;
    const starts = flowStarts(next.fresh, last.current);
    if (!starts.length) return;
    // one answer holds some seconds of events: they leave in the order and at the pace they happened
    const now = performance.now(), born = starts.map((event) => ({ key: String(++serial.current), event, born: now + Math.min(POLL_MS, Math.max(0, event.ts - (before ?? event.ts))) }));
    setPulses((p) => [...p, ...born]);
    const t = setTimeout(() => { timers.current.delete(t); setPulses((p) => p.filter((x) => !born.includes(x))); }, POLL_MS + FLASH_MS);
    timers.current.add(t);
  }, [data?.events]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  return { pulses, last: last.current };
}
// #endregion

// #region objects
// A window's lines, newest at the bottom. What arrives fades in from below and pushes the rest up; lines
// that were there when the window was built stay still. Done by hand, not by CSS: an animation of the
// element would run again each time the painter shows it.
function Lines({ lines, ops }: { lines: string[]; ops?: string[] }) {
  const kept = useRef<TailLine[]>([]), box = useRef<HTMLDivElement>(null), had = useRef<Set<number> | null>(null);
  const keyed = useMemo(() => (kept.current = carryKeys(kept.current, lines)), [lines.join("\n")]);
  const typed = !!ops?.some((o) => o === "think" || o === "tool"); // a server that says what each line is
  useLayoutEffect(() => {
    const before = had.current;
    had.current = new Set(keyed.map((l) => l.key));
    if (!before || !box.current || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const els = [...box.current.children] as HTMLElement[], added = keyed.map((l) => !before.has(l.key));
    if (!added.includes(true)) return;
    const up = els.reduce((sum, el, i) => sum + (added[i] ? el.offsetHeight : 0), 0);
    els.forEach((el, i) => el.animate([{ translate: `0 ${up}px`, ...(added[i] ? { opacity: 0 } : {}), offset: 0 }], { duration: EASE_MS, easing: "ease-out" }));
  }, [keyed]);
  // the outer box takes the room, the inner one as many whole rows of it as there are (styles.css)
  return <div className="cm-lines"><div ref={box} className="cm-rows">{keyed.map((l, i) => <div key={l.key} className={ops?.[i] ? `cm-line ${ops[i]}` : typed ? "cm-line reply" : "cm-line"}>{l.text}</div>)}</div></div>;
}

const tint = (hub: string, color?: string) => ({ "--tint": projectCssTint(hub, color, tintOf) });
// One that is over stays as it was, faded out.
function Pill({ status, noticed }: { status: MapStatus; noticed?: boolean }) { // noticed: waiting only because of a notice
  const last = useRef<"waiting" | "ready" | null>(null), on = status === "waiting" || status === "ready";
  if (status === "waiting" || status === "ready") last.current = status;
  return last.current ? <span className={`cm-pill${last.current === "waiting" ? (noticed ? " noticed" : " waiting") : ""}${on ? "" : " gone"}`}>{last.current === "waiting" ? (noticed ? "Notice" : "Waiting") : "✓ Done"}</span> : null;
}
// A provider's own mark (the one the model picker shows); null: no such provider.
export type MarkOf = (provider: string) => React.ReactNode;
const Marks = React.createContext<MarkOf>(() => null);
// An object's glyph: its provider's mark, a glyph or image of its own `icon`, else its kind's (by its type where the kind has one).
function Icon({ object }: { object: MapObject }) {
  const mark = React.useContext(Marks)(object.icon ?? "");
  if (mark) return <span className="cm-mark">{mark}</span>;
  const fallback = object.icon && hasGlyph(object.icon) ? object.icon : kindOf(object.kind).bySub?.[object.sub ?? ""] ?? kindOf(object.kind).icon;
  if (object.image) return <ProjectIcon image={object.image} fallback={fallback} />;
  return <Glyph name={fallback} />;
}
// The round node every object is: its glyph in a status ring, and a load ring round that.
function Disc_({ object, size, load }: { object: MapObject; size: number; load?: number }) {
  const cpu = object.kind === "container" || object.kind === "process" ? useOf(object).cpu : undefined;
  return (
    <span className="cm-disc" style={{ width: size, height: size }}>
      {cpu !== undefined ? <svg className="cm-cpu" viewBox="-20 -20 40 40" aria-hidden><Dial value={cpu} r={18} width={3} /></svg> : load !== undefined && <span className="cm-load" style={{ "--load": load } as React.CSSProperties} />}
      <Icon object={object} />
      {object.kind === "device" && object.status === "held" && object.until !== undefined && <Countdown key={object.until} id={object.id} until={object.until} />}
      {!!object.waiting && <span className="cm-queue">{object.waiting}</span>}
    </span>
  );
}
// How much of a hold is left, as an arc that runs down by itself (no redraw). The whole of it: what was left
// when this hold was first seen.
const holds = new Map<string, { until: number; whole: number }>();
export function Countdown({ id, until }: { id: string; until: number }) {
  const left = Math.max(0, until - serverNow());
  let had = holds.get(id);
  if (!had || had.until !== until) holds.set(id, (had = { until, whole: Math.max(left, 1) }));
  const share = Math.min(1, left / had.whole);
  return (
    <svg className="cm-count" viewBox="-18 -18 36 36" aria-hidden>
      <Dial value={share} r={16} width={2.5} start={0} sweep={360} drain={Math.round(left / 1000)} plain />
    </svg>
  );
}

// What the painter works on: the parts each object has in the DOM now, and which it should have.
type Stage = { built: Built; els: Elements; changed: () => void };
const Stage = React.createContext<Stage>(null!);
// An object that goes while it is on screen (gone from the data, or its layer off) leaves a picture of
// itself that fades out: nothing of it can be tapped or found.
function leaveGhost(el: HTMLElement): void {
  if (el.style.display === "none" || !el.parentElement?.isConnected) return;
  const ghost = el.cloneNode(true) as HTMLElement;
  for (const node of [ghost, ...ghost.querySelectorAll<HTMLElement>("*")]) {
    for (const name of ["data-id", "data-tap", "data-drag", "data-el", "role", "tabindex", "aria-label", "title"]) node.removeAttribute(name);
    node.style.pointerEvents = "none";
  }
  ghost.classList.add("cm-ghost");
  ghost.setAttribute("aria-hidden", "true");
  el.parentElement.appendChild(ghost);
  ghost.animate([{ opacity: 0, offset: 1 }], { duration: EASE_MS, easing: "ease-in-out", fill: "forwards" }).finished.then(() => ghost.remove(), () => ghost.remove());
}
// The painter reads an object's parts again after each time it rendered.
function useParts(id: string, _again?: number) {
  const { els, changed } = React.useContext(Stage), slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { const el = slot.current; return () => { if (el) leaveGhost(el); }; }, []);
  useLayoutEffect(() => {
    const el = slot.current;
    if (!el) return;
    els.set(id, partsOf(el));
    changed();
    return () => { els.delete(id); };
  });
  return slot;
}

const lists = new Map<string, MapItem[]>(); // the whole list of each stack that is open (map-stack.ts)
// A stack: a ring in its project with its name and how many on it; zoomed into, its members are in it, the
// newest in the middle and first to show. A server that lists no members has their titles only.
function Stack({ object, status, found, picked, onTap, member, hubColor }: NodeProps) {
  const { built } = React.useContext(Stage), id = object.id, key = id + "#n";
  const shown = useSyncExternalStore(useCallback((changed: () => void) => built.watch(key, changed), [built, key]), () => built.get(key));
  const slot = useParts(id, shown), R = stackRadius(stackCount(object)), of = holdsKind(object) ?? "note";
  const [all, setAll] = useState<MapItem[] | null>(null), open = (shown > 8 || picked) && stackCount(object) > (object.items?.length ?? 0); // more than the poll carries
  useEffect(() => { if (!open) return; const stop = watchStack(id, (items) => { setAll((had) => unchanged(had, items)); lists.set(id, items); }); return () => { stop(); lists.delete(id); setAll(null); }; }, [id, open]);
  const members: { id?: string; label: string; open?: MapObject["open"] }[] = all ?? object.items ?? [...(object.detail?.lines ?? [])].reverse().filter((l) => !/^\+\d+$/.test(l)).map((label) => ({ label }));
  return (
    <div ref={slot} data-id={id} className={`cm-slot${picked ? " picked" : ""}${found ? " found" : ""}`} style={{ zIndex: 1, ...tint(object.group ?? id, hubColor) } as React.CSSProperties}>
      <div className={"cm-item cm-stack" + (shown && members.length ? " out" : "") + (object.dim ? " dim" : "") + (status === "waiting" ? " waiting" : "") + (object.noticed ? " noticed" : "")} data-kind={object.kind}>
        <div className="cm-ring" data-el="region" data-tap={"object:" + id} role="button" tabIndex={0} aria-label={object.label} style={{ width: 2 * R, height: 2 * R, left: -R, top: -R }} onKeyDown={(e) => { if (e.key === "Enter") onTap(id); }} />
        <span className="cm-ring-name" data-el="label" data-tap={"object:" + id}>{object.label} <b>{object.sub}</b>{status === "waiting" && <Pill status={status} noticed={object.noticed} />}</span>
        {members.slice(0, shown).map((m, i) => {
          const p = stackPlace(i);
          return (
            <span key={m.id ?? i} className={"cm-member" + (member !== undefined && m.id === member ? " picked" : "")} data-chat={m.open && !m.open.artifact ? m.open.chat : undefined} style={{ left: `calc(${p.x.toFixed(1)}px * var(--sp, 1))`, top: `calc(${p.y.toFixed(1)}px * var(--sp, 1))` }} title={m.label} {...(m.id ? { "data-tap": `item:${id}\t${m.id}`, role: "button", tabIndex: 0 } : {})}>
              <span className="cm-member-dot"><Glyph name={kindOf(of).icon} /></span>
              <span className="cm-member-name">{m.label}</span>
            </span>
          );
        })}
      </div>
    </div>
  );
}

// `under`: the chat's own state, where something nobody has seen shows it as waiting; `noticed`: a notice, not a question
type Shown = MapObject & { under?: MapStatus; noticed?: boolean };
type NodeProps = { object: Shown; sig: string; status: MapStatus; label: string; pile: boolean; lit: boolean; onTap: (id: string) => void; into?: Point; found: boolean; picked: boolean; member?: string; hubColor?: string }; // member: the row picked in a stack. into: the branch it was just merged into, from here
// One object. A node and, where its kind opens into one, a window round it: the painter (map-paint.ts) places
// both and shows as much of each as the zoom says. Only the parts the view needs are there (map-built.ts).
const Item = React.memo(ItemShell, (a, b) => a.sig === b.sig && a.object.id === b.object.id);
function ItemShell(props: NodeProps) {
  const { built } = React.useContext(Stage), id = props.object.id;
  const level = useSyncExternalStore(useCallback((changed: () => void) => built.watch(id, changed), [built, id]), () => built.get(id));
  if (!level) return null;
  if (props.object.card) return <PinnedCard {...props} />;
  return slotOf(props.object)?.circle ? <Stack {...props} /> : <ItemView {...props} level={level} />;
}
// A pinned card (map-pinned.tsx): the painter places it and its mark.
function PinnedCard({ object, found, picked, hubColor }: NodeProps) {
  const slot = useParts(object.id);
  return (
    <div ref={slot} data-id={object.id} className={`cm-slot${picked ? " picked" : ""}${found ? " found" : ""}`} style={{ zIndex: 16, ...tint(object.group ?? object.id, hubColor) } as React.CSSProperties}>
      <CardFace card={object.card!} object={object.id} />
    </div>
  );
}
function ItemView({ object, status, label, pile, onTap, lit, into, found, picked, level, hubColor }: NodeProps & { level: number }) {
  const full = slotOf(object)!, slot = useParts(object.id);
  const chat = chatOf(object), noticed = !!object.noticed, own = object.under ?? status; // own: what the chat itself is at
  const window_ = full.shape === "window", rows = object.detail?.rows ?? [], drag = object.id;
  const [sent, setSent] = useState<{ text: string; at: number }[]>([]);
  const server = object.detail?.lines ?? [];
  const unseen = sent.filter((m) => Date.now() - m.at < SENT_MS && !server.some((l) => l.includes(m.text.slice(0, 30))));
  const disc = (kindOf(object.kind).node?.disc ?? 0) * (object.inner ? INNER : 1) || full.disc || 44;
  const style = { zIndex: 1 + Math.round(object.weight * 10), ...tint(object.group ?? object.id, hubColor), ...(into ? { "--mx": `${into.x}px`, "--my": `${into.y}px` } : {}) } as React.CSSProperties;
  return (
    <div ref={slot} data-id={object.id} className={`cm-slot${picked ? " picked" : ""}${found ? " found" : ""}${lit ? " lit" : ""}${into ? " merging" : ""}`} style={style}>
      <div className={`cm-item ${window_ ? "cm-morph" : "cm-node"} ${status}${object.direct ? " direct" : ""}${object.dim ? " dim" : ""}${noticed ? " noticed" : ""}`}
        data-kind={object.kind} data-tap={"object:" + object.id} role="button" tabIndex={0} aria-label={object.label} title={[object.label, object.sub].filter(Boolean).join(" · ")}
        onKeyDown={(e) => { if (e.key === "Enter") onTap(object.id); }}>
        {window_ && !!(level & FRAME) && (
          <div className="cm-frame" data-el="frame" style={{ width: full.w, height: full.h, left: -full.w / 2, top: -full.h / 2 }}>
            <div className="cm-body">
            <div className="cm-head" data-drag={drag} {...(titleOpens(object) ? { "data-tap": "title:" + object.id } : {})}>
              <span className="cm-mini"><Icon object={object} /></span>
              <span className="cm-name">{object.label}</span>
              {object.sub && <span className="cm-model">{object.sub}</span>}
            </div>
            {<Lines lines={unseen.length ? [...server, ...unseen.map((m) => m.text)] : server} ops={unseen.length ? [...server.map((_, i) => object.detail?.ops?.[i] ?? ""), ...unseen.map(() => "you")] : object.detail?.ops} />}
            <div className={"cm-phase" + (status === "waiting" ? (noticed ? " noticed" : " waiting") : "")}>{status === "waiting" ? (noticed ? "Notice" : "Waiting") : rows.map((r) => [r.label, r.value].filter(Boolean).join(" · ")).join("  ")}</div>
            {canSay(object) && <Say chat={object.open!.chat} id={object.id} status={own} onSent={(text, ok) => setSent((s) => (ok ? [...s.slice(-4), { text, at: Date.now() }] : s.filter((m) => m.text !== text)))} />}
            </div>
          </div>
        )}
        <span className="cm-face" data-el="face" data-drag={drag}>
          {pile && <span className="cm-stk" data-el="stk" style={{ width: disc, height: disc }} />}
          <Disc_ object={object} size={disc} load={object.load} />
          <span className="cm-hit" data-el="hit" />
        </span>
        {!!(level & LABEL) && (
          <span className="cm-label" data-el="label" data-drag={drag}>
            <span className="cm-name">{object.label}</span>
            {label && <span className="cm-kind" data-el="kind">{label}</span>}
          </span>
        )}
        <span className="cm-badge" data-el="badge"><Pill status={status} noticed={noticed} /></span>
      </div>
    </div>
  );
}

// #region a machine's dials
// Processor and memory round its glyph, disk and network small beside them, on a fixed log scale.
function Dials({ object }: { object: MapObject }) {
  const { off, cpu, mem, io } = dialsOf(object);
  return (
    <span className={"cm-dials" + (off ? " off" : "")}>
      <svg viewBox="-200 -200 400 400" aria-hidden>
        <circle className="cm-dials-back" r={DIAL_R + 8} />
        <Dial value={cpu} r={136} width={26} />
        <Dial value={mem} r={102} width={26} />
        <g data-el="nums">
          {cpu !== undefined && <text className="cm-cap cm-over" x={0} y={-42} textAnchor="middle">CPU</text>}
          {cpu !== undefined && <text className={"cm-num first " + loadLevel(cpu)} x={0} y={20} textAnchor="middle"><tspan className="cm-cap">CPU </tspan>{percent(cpu)}</text>}
          {mem !== undefined && <text className="cm-cap cm-over second" x={0} y={30} textAnchor="middle">MEM</text>}
          {mem !== undefined && <text className={"cm-num second " + loadLevel(mem)} x={0} y={66} textAnchor="middle"><tspan className="cm-cap">MEM </tspan>{percent(mem)}</text>}
        </g>
        <g data-el="io">
          {io.map((d) => (
            <g key={d.name} transform={`translate(${d.side * IO_X} ${IO_Y})`}>
              <circle className="cm-dials-back" r={IO_R + 4} />
              <Dial value={d.fill} r={IO_R - 5} width={9} plain />
              {d.text && <text className="cm-io-n" y={5} textAnchor="middle">{d.text.n}</text>}
              {d.text && <text className="cm-io-u" y={24} textAnchor="middle">{d.text.unit}</text>}
              <text className="cm-cap" y={IO_R + 24} textAnchor="middle">{d.name}</text>
            </g>
          ))}
        </g>
      </svg>
      <span className="cm-dials-icon"><Icon object={object} /></span>
    </span>
  );
}
// #endregion

// A project's own node, at every zoom.
type HubProps = { object: MapObject; state: MapStatus; noticed: boolean; found: boolean; picked: boolean; onZoom: (id: string) => void };
// Rendered again only when something it draws says something else: a new object with the same words is not that.
const HUB_DRAWS = ["kind", "label", "sub", "icon", "image", "color", "load", "detail", "dim"] as const;
export const sameHub = (a: HubProps, b: HubProps): boolean => a.state === b.state && a.noticed === b.noticed && a.found === b.found && a.picked === b.picked && HUB_DRAWS.every((k) => same(a.object[k], b.object[k]));
const Hub = React.memo(function Hub({ object: h, state, noticed, found, picked, onZoom }: HubProps) {
  const slot = useParts(h.id);
  return (
    <div ref={slot} data-id={h.id} className={"cm-slot" + (picked ? " picked" : "") + (found ? " found" : "")} style={{ zIndex: 15, ...tint(h.id, h.color) } as React.CSSProperties}>
      <div className={`cm-item cm-hub ${state}${noticed ? " noticed" : ""}`}>
        <span className="cm-face" data-el="face" data-tap={"hub:" + h.id}>
          {kindOf(h.kind).rows && h.detail?.rows?.length ? <Dials object={h} /> : <Disc_ object={h} size={HUB_DISC} load={h.load} />}
        </span>
        <span className="cm-hit" data-el="hit" data-tap={"hub:" + h.id} />
        <span className="cm-label" data-el="label" data-tap={"hub:" + h.id} role="button" tabIndex={0} aria-label={h.label} onKeyDown={(e) => { if (e.key === "Enter") onZoom(h.id); }}>
          <span className="cm-name"><ProjectMark image={h.image} />{h.label}</span>
        </span>
        <span className="cm-badge" data-el="badge" data-tap={"badge:" + h.id}><Pill status={state} noticed={noticed} /></span>
      </div>
    </div>
  );
}, sameHub);
// #endregion

// What a tap on a thing with nothing to open says about it. All of it is on the screen: the card is moved
// up by its own height where it would end below, and scrolls where the screen is lower than it is.
function Card({ note, size }: { note: { rows: { label: string; value: string }[] } & Point; size: Size }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (el) el.style.top = `${Math.max(8, Math.min(note.y + 12, size.h - el.offsetHeight - 8))}px`;
  }, [note, size.h]);
  return (
    <div ref={box} className="cm-note" style={{ left: Math.max(8, Math.min(note.x, size.w - 288)), maxHeight: size.h - 16 }}>
      {note.rows.map((r, i) => <React.Fragment key={i}><strong>{r.label}</strong>{r.value && <p>{r.value}</p>}</React.Fragment>)}
    </div>
  );
}

// #region wire names
// The names written along the selected object's wires, on the screen and not in the scene. Only this renders
// when they move.
type Tags = { get: () => Along[]; set: (tags: Along[]) => void; watch: (changed: () => void) => () => void };
function createTags(): Tags {
  let now: Along[] = [], sig = "";
  const watched = new Set<() => void>();
  return {
    get: () => now,
    set(tags) {
      const next = tags.map((t) => `${t.key} ${t.d} ${t.text} ${t.alpha.toFixed(3)}`).join("|");
      if (next === sig) return;
      sig = next; now = tags; watched.forEach((f) => f());
    },
    watch(changed) { watched.add(changed); return () => { watched.delete(changed); }; },
  };
}
const WireNames = React.memo(function WireNames({ tags }: { tags: Tags }) {
  const list = useSyncExternalStore(tags.watch, tags.get);
  return (
    <svg className="cm-names" aria-hidden={!list.length}>
      {list.map((t, i) => (
        <g key={t.key} style={{ opacity: t.alpha }}>
          <path id={`cm-w${i}`} d={t.d} fill="none" />
          <text data-tap={"wire:" + t.wire} dy="-4"><textPath href={`#cm-w${i}`} startOffset="50%" textAnchor="middle">{t.text}</textPath></text>
        </g>
      ))}
    </svg>
  );
});
// #endregion

// #region composer
// `now`: the server's clock, so a result of this chat counts as unread from here.
export type StartInCircle = (text: string, circle: string, now: number) => Promise<{ id: string } | { error: string }>;
const draftText = (hub: string) => loadDraft("circle:" + hub.slice(hub.indexOf(":") + 1)).trim(); // kept when the map is left, and shared with the composer beside the map

function Composer({ circle, name, now, start, onStarted, onClose, onExpand }: { onExpand: (files?: File[]) => void; circle: string; name: string; now: number; start: StartInCircle; onStarted: (id: string) => void; onClose: () => void }) {
  const [text, setText] = useState(() => loadDraft("circle:" + circle));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null), form = useRef<HTMLFormElement>(null);
  // it opens on no machine's dials: where it stands by itself if that is clear, else where it is
  useLayoutEffect(() => {
    const el = form.current, root = el?.closest(".cm-root");
    if (!el || !root) return;
    const place = () => {
      el.removeAttribute("style");
      const r0 = root.getBoundingClientRect(), dials = [...root.querySelectorAll(".cm-dials-back")].map((d) => d.getBoundingClientRect()).filter((r) => r.width);
      const avoid = dials.map((r) => ({ left: r.left - r0.left, top: r.top - r0.top, right: r.right - r0.left, bottom: r.bottom - r0.top }));
      const b = el.getBoundingClientRect(), own = { left: b.left - r0.left, top: b.top - r0.top, right: b.right - r0.left, bottom: b.bottom - r0.top };
      if (!avoid.some((a) => a.left < own.right && own.left < a.right && a.top < own.bottom && own.top < a.bottom)) return;
      const at = placeBox({ w: r0.width, h: r0.height }, { w: b.width, h: b.height }, avoid);
      Object.assign(el.style, { width: `${b.width}px`, left: `${at.left}px`, top: `${at.top}px`, right: "auto", bottom: "auto", borderRadius: "14px" });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [circle]);
  useEffect(() => { box.current?.focus(); }, [circle]);
  const write = (value: string) => { setText(value); saveDraft("circle:" + circle, value, "map"); };
  const send = async () => {
    if (sending || !text.trim()) return;
    setSending(true); setError(null);
    const why = await start(text.trim(), circle, now);
    setSending(false);
    if ("id" in why) { write(""); onStarted(why.id); } else setError(why.error);
  };
  return (
    <form ref={form} className="cm-composer" aria-label="New chat" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <div className="cm-composer-head">
        <span>New chat · {name}</span>
        <button type="button" className="cm-expand" onClick={() => onExpand()} aria-label="Composer" title="Composer"><Expand /></button>
        <button type="button" onClick={onClose} aria-label="Close" title="Close">×</button>
      </div>
      <textarea ref={box} onPaste={(e) => { const add = pastedImages(e.clipboardData); if (add.length) { e.preventDefault(); onExpand(add); } }} onDragOver={(e) => e.preventDefault()} onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); onExpand(Array.from(e.dataTransfer.files)); } }} rows={4} value={text} aria-label="Message" onChange={(e) => write(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !matchMedia("(pointer: coarse)").matches) { e.preventDefault(); void send(); } }} />
      <div className="cm-composer-foot">
        <span className="cm-composer-err">{error && `Start failed: ${error}`}</span>
        <button type="submit" className="cm-send" disabled={sending || !text.trim()}>Send</button>
      </div>
    </form>
  );
}
// #endregion

// The small label under an object's name.
const subOf = (o: Pick<MapObject, "kind" | "sub">): string => (o.kind === "process" && o.sub ? tailSub(o.sub) : o.sub ?? kindOf(o.kind).title ?? "");

// A queue for a device is a wire only while the device is looked at.
export const drawnLink = (l: { from: string; to: string; kind: string }, selected: string | null): boolean => l.kind !== "waits" || selected === l.from || selected === l.to;
// A project and something in it: the circle says that, no wire does.
export function isMembership(byId: ReadonlyMap<string, Pick<MapObject, "group">>, a: string, b: string): boolean {
  return byId.get(a)?.group === b || byId.get(b)?.group === a;
}
// The circle whose border the point is on, within `tol` px, while the circle is small enough to be tapped as one.
export function borderAt(regions: readonly { id: string; x: number; y: number; r: number }[], v: View, size: Size, p: Point, tol: number): string | null {
  let best: string | null = null, near = tol;
  for (const o of regions) {
    const R = o.r * v.k, d = Math.abs(Math.hypot(p.x - (o.x - v.x) * v.k, p.y - (o.y - v.y) * v.k) - R);
    if (d <= near && R < Math.min(size.w, size.h) / 2) { near = d; best = o.id; }
  }
  return best;
}

type Props = {
  onMenu: () => void; onStart: StartInCircle;
  onPanel: (chat: string, at: number | undefined, name: string) => void; // its composer over the map
  unread: (id: string, at: number) => boolean; // the sidebar's definition
  onRead: (chats: { chat: string; at: number }[]) => void; // seen here: what the sidebar then shows as read
  onView: (chat: string, artifact: string) => Promise<string | null>; // null: shown, else why not
  markOf: MarkOf;
  readTick: number;                       // counts changes of what is read: `unread` is asked again
  fit: number;                            // counts presses of the Map button on the map
  viewRef: React.MutableRefObject<View | null>; // where the map stands, for the history
  at: { view: View; n: number } | null;   // where Back or Forward puts it
  onJump: (from: View, to: View, chat: string | null) => void; // a jump along a wire
  say: SayApi;                            // the chat view's send and stop
  goTo: { id: string; n: number; quiet?: boolean; plain?: boolean; row?: string } | null; // a chat picked outside the map: fly to it. quiet: Back or Forward, no new step. plain: to a project itself, not to what asks in it. row: "stack\titem"
  onFocus: (chat: string | null, byPerson: boolean) => void; // what is selected, as a chat of the sidebar
  query: string; enter: number;           // the search text; enter: fly to its first match
  panel: PanelAt | null;                  // what the composer beside the map has open
  onCompose: (circle: string, name: string, files?: File[]) => void; // a new chat's box, opened in full
};
const NONE: Pick<MapData, "objects" | "links"> = { objects: [], links: [] };
// one number for one answer's object: what did not change keeps it (map-share.ts)
const ids = new WeakMap<MapObject, number>();
let serial = 0;
const idOf = (o: MapObject): number => { let n = ids.get(o); if (n === undefined) ids.set(o, (n = ++serial)); return n; };
const lastAwake = new Map<string, number>(); // when each object last had reason for a window
const pins = new Map<string, Point>(); // objects a person dragged, from their hub's centre: for the session
let asking: ReadonlyMap<string, Asking> = new Map(); // outlives the map: coming back to it ripples nothing again

function ChatMapOverlay({ onMenu, onPanel, onStart, onView, unread, onRead, markOf, say, fit, goTo, onFocus, panel, onCompose, query, enter, viewRef, at, onJump }: Props) {
  const [tails, setTails] = useState(false); // a window is open enough to be read
  const [asked, setAsked] = useState<string | null>(null); // a chat being gone to that the map does not hold
  const [pickedChat, setPickedChat] = useState<string | null>(null); // the chat of what is picked
  const wanted = useRef<{ id: string; n: number; stay?: boolean; quiet?: boolean; plain?: boolean; row?: string } | null>(null) /* stay: the zoom is left, the view only moves to show it */;
  // the server is told which chat is read (`focus=`): it adds one the map lacks, and sends more of its project
  const going = asked && wanted.current?.id === asked ? asked : null;
  const reading = going ?? pickedChat ?? (panel ? panelFocus(panel) : null);
  const { data: live, error, pull } = useMapData(tails, reading ? parseSub(reading)?.chat ?? reading : null);
  const [hidden, setHidden] = useState(readHidden);
  // only what is alive is drawn (map-archive.ts); what is picked, open, being gone to or brought back stays
  const revealed = useSyncExternalStore(watchRevealed, getRevealed);
  const [selected, setSelected] = useState<string | null>(null);
  // a notice nobody has seen; with an unread result it keeps a closed chat on the map
  const noticedSig = useNoticed();
  const noticedChats = useMemo(() => new Map(noticedSig.split(" ").map((x) => x.split(":") as [string, string])), [noticedSig]);
  const typing = useRef<string | null>(null); // the window being written in: it is held open and in view
  const asks = new Set((live?.objects ?? []).filter((o) => isClosed(o) && o.open && (noticedChats.has(o.open.chat) || statusOf(o, unread) === "ready")).map((o) => o.open!.chat));
  const { data: alive, came } = useArchived(live, new Set([selected, panel ? panelFocus(panel) : null, wanted.current?.id ?? null].filter((x): x is string => !!x)), revealed, asks, typing.current);
  const data = useMemo(() => (alive ? withoutLayers(alive, hidden) : null), [alive, hidden]);
  useEffect(() => { if (live) sources.data = live; }, [live]);
  useEffect(() => { retryIcons(); }, [live]);
  const { pulses, last: flows } = usePulses(data);
  const toggle = (layer: string) => setHidden((h) => { const next = new Set(h); if (!next.delete(layer)) next.add(layer); saveHidden(next); return next; });
  const stageRef = useRef<HTMLDivElement>(null), worldRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size>(() => kept?.size ?? { w: window.innerWidth, h: window.innerHeight });
  const view = useRef<View>(kept?.view ?? { x: 0, y: 0, k: 1 });
  const flight = useRef(0);
  const bounds = useRef<{ scene: (k: number) => Rect; min: number } | null>(null);
  const settled = useRef<Settled>(new Map());
  const input = useRef<PaintInput | null>(null), ease = useRef(createEase());
  // the frame that places the nodes: asked for by setting `dirty`, none while nothing does (map-sleep.ts)
  const gate = useRef<Gate>(null!);
  gate.current ??= createGate({ request: (run) => requestAnimationFrame(run), cancel: (id) => cancelAnimationFrame(id), hidden: () => document.hidden });
  const dirty = gate.current.dirty;
  const zoomed = useRef(-Infinity), resting = useRef<ReturnType<typeof setTimeout> | undefined>(undefined); // when the zoom last changed
  const keep = useRef(createKeep()); // what this zoom was drawn with: new data moves nothing by it
  const [tidied, setTidied] = useState(0); // counts Fit presses
  const tween = useRef<{ from: Map<string, Point>; began: number } | null>(null), last = useRef(new Map<string, Point>()); // where each was last drawn settled
  const [composer, setComposer] = useState<string | null>(null); // the hub a new chat is being written for
  const [note, setNote] = useState<({ rows: { label: string; value: string }[] } & Point) | null>(null);
  const [drag, setDrag] = useState<(Point & { id: string }) | null>(null);
  const [focus, setFocus] = useState<string | null>(null); // the object pointed at: its wires light, the rest dims
  const hold = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [pinned, setPinned] = useState(0);
  const gesture = useRef<Gesture | null>(null);
  const parked = useRef<{ id: number; p: Point } | null>(null); // a finger on an input row or a button
  const tapped = useRef<{ tap: string; at: Point } | null>(null);
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null);
  const dismissed = useRef(false), onName = useRef(false), downAt = useRef(0), empty = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [found, setFound] = useState<string | null>(null); // the object just flown to
  const sought = useRef<string | null>(null); // the same, for the painter
  sought.current = found;
  const canvasRef = useRef<HTMLCanvasElement>(null), fx = useRef<ReturnType<typeof createFx> | null>(null);
  const [here, setHere] = useState<string | null>(null); // the hub the screen is in, while its label is off it
  const title = useRef<HTMLDivElement>(null), titled = useRef<Here | null>(null);
  const tags = useRef<Tags>(null!), painted = useRef<Scene | null>(null), hot = useRef<string | null>(null);
  tags.current ??= createTags();
  const [member, setMember] = useState<string | null>(null); // "stack\trow": the row picked in a stack
  const pickedMember = useRef<string | null>(null);
  const picked = useRef<string | null>(null), side = useRef<ReadonlySet<string>>(new Set()); // the selection, for the painter and the handlers
  const flown = useRef<{ wire: string; from: View; to: View } | null>(null); // the last jump along a wire
  // its strength follows the view as everything else does, written straight onto it
  // Where it would lie on a window, a node or a name, it moves to the foot of the map, else it is not shown.
  const occupied = useRef<Box[]>([]), pill = useRef<{ key: string; w: number; h: number; top: number } | null>(null);
  const showTitle = useCallback(() => {
    const el = title.current, at = titled.current;
    let alpha = el && at && at.id === el.dataset.hub ? at.alpha : 0;
    const screen = places.current?.size;
    if (el && screen && alpha >= 0.02) {
      const key = `${el.dataset.hub} ${el.textContent} ${screen.w}x${screen.h}`;
      if (pill.current?.key !== key) { el.style.top = ""; pill.current = { key, w: el.offsetWidth, h: el.offsetHeight, top: el.offsetTop }; }
      const own = pill.current, top = titleSpot(screen.w, own, [own.top, screen.h - own.h - 12], occupied.current);
      if (top === null) alpha = 0;
      el.style.top = top === null || top === own.top ? "" : `${top}px`;
    }
    document.documentElement.toggleAttribute("data-cm-title", alpha >= 0.02); // for what must keep clear of it (styles.css)
    if (!el) return;
    el.style.opacity = alpha.toFixed(3);
    el.style.visibility = alpha < 0.02 ? "hidden" : "";
  }, []);
  const places = useRef<{ laid: GraphLayout; size: Size } | null>(null);
  const moved = useRef(kept?.moved ?? false); // a person moved the view: until then it follows the whole map
  const restore = useRef(kept);
  const beside = useRef(false); // the composer is beside the map, or has only just gone
  if (panel) beside.current = true;

  const saying = useRef(say);
  saying.current = say;
  const sayHere = useRef<SayHere | null>(null);
  sayHere.current ??= {
    send: (chat, text) => saying.current.send(chat, text), stop: (chat) => saying.current.stop(chat), ask: (chat) => saying.current.ask(chat), compose: (chat, files) => saying.current.compose(chat, files),
    focus: (id) => {
      typing.current = id; dirty.current = true;
      if (!id) return;
      halt(); setNote(null); setComposer(null); selectRef.current(id);
      setTimeout(() => inViewRef.current(), 350); // once the keyboard is up
    },
  };
  const inViewRef = useRef<() => void>(() => {});
  // #region camera: the world is moved on the element itself, so that a pan or a zoom renders nothing
  const placed = useRef<{ view: View; follows: boolean; occupied: Box[] } | null>(null); // the last frame that placed things
  const show = useCallback((v: View) => {
    const world = worldRef.current;
    if (!world) return;
    // --u (the size of a screen pixel, for tap targets) is inherited by everything: written once the zoom stands
    const unit = () => world.style.setProperty("--u", String(1 / view.current.k));
    if (bounds.current) v = keepIn(v, bounds.current.scene(v.k), places.current?.size ?? { w: window.innerWidth, h: window.innerHeight });
    if (v.k !== view.current.k) {
      zoomed.current = performance.now();
      clearTimeout(resting.current);
      resting.current = setTimeout(() => { unit(); dirty.current = true; }, REST_MS + 20);
    }
    view.current = v;
    viewRef.current = v;
    world.style.transform = `translate(${-v.x * v.k}px, ${-v.y * v.k}px) scale(${v.k})`;
    if (!world.style.getPropertyValue("--u")) unit();
    const at_ = placed.current;
    if (!at_ || !onlyPan(at_.view, v, at_.follows)) { dirty.current = true; return; }
    // a pan: the world and the canvas move, nothing on them is placed again
    occupied.current = panned(at_.occupied, at_.view, v);
    showTitle();
    fx.current?.follow();
  }, []);
  // one frame of everything on it: after a render, and while the view or the places move
  const frame = useCallback((now: number) => {
    const base = input.current;
    if (!base || !fx.current) return;
    dirty.current = false;
    const t = tween.current, done = t ? Math.min(1, (now - t.began) / SETTLE_MS) : 1, e = 1 - (1 - done) ** 3, fresh = new Map<string, number>();
    // what a new layout moved slides from where it was; what is new fades in
    const ease = <T extends Point & { id: string; hub?: string }>(o: T): T => {
      if (!t) return o;
      let was = t.from.get(o.id);
      if (!was) { fresh.set(o.id, e); was = o.hub ? t.from.get(o.hub) : undefined; if (!was) return o; }
      return { ...o, x: was.x + (o.x - was.x) * e, y: was.y + (o.y - was.y) * e };
    };
    const items = base.items.map(ease), hubs = base.hubs.map((h) => ({ ...ease(h), top: h.top + (ease(h).y - h.y) }));
    last.current = new Map([...items, ...hubs].map((o) => [o.id, { x: o.x, y: o.y }]));
    if (done >= 1) tween.current = null; else dirty.current = true;
    const { built, els } = stage.current!;
    const sheet = base.narrow && items.some((i) => i.card) ? document.querySelector(".mc-panel") : null;
    const foot = sheet && stageRef.current ? sheet.getBoundingClientRect().top - stageRef.current.getBoundingClientRect().top : undefined;
    const out = paint({ ...base, items, hubs, foot: foot && foot > 120 ? foot : undefined, now: serverNow(), at: now, rest: now - zoomed.current >= REST_MS, lead: typing.current ?? picked.current ?? pickedMember.current?.split("\t")[0] ?? sought.current, hot: hot.current, selected: side.current, straight: localStorage.getItem("ct-map-straight") === "1", typing: typing.current }, view.current, els, fresh);
    painted.current = out.scene;
    placed.current = { view: view.current, follows: out.follows || !!typing.current, occupied: out.occupied };
    tags.current.set(out.tags);
    if (base.ease.turn()) dirty.current = true;
    for (const [id, need] of out.need) built.set(id, levelOf(built.get(id), need)); // what renders for it paints again
    for (const [id, n] of out.inside) built.set(id + "#n", n);
    fx.current.scene(out.scene);
    setTails(out.tails);
    titled.current = out.here;
    occupied.current = out.occupied;
    showTitle();
    setHere(out.here?.id ?? null);
  }, []);
  // parts that just rendered are placed before the browser shows them
  const stage = useRef<Stage | null>(null), due = useRef(false);
  stage.current ??= { built: createBuilt(), els: new Map(), changed: () => {
    dirty.current = true;
    if (due.current) return;
    due.current = true;
    queueMicrotask(() => { due.current = false; if (dirty.current) frame(performance.now()); });
  } };
  // declared before the canvas's own loop, so that in each frame the places are set before it draws them
  useEffect(() => {
    const { start, wake, stop } = gate.current, beat = keepBeat();
    start(frame);
    document.addEventListener("visibilitychange", wake);
    return () => { document.removeEventListener("visibilitychange", wake); beat(); stop(); };
  }, [frame]);
  const halt = useCallback(() => cancelAnimationFrame(flight.current), []);
  const fly = useCallback((to: View) => {
    halt();
    const from = view.current, began = performance.now(), area = places.current?.size ?? size;
    const step = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - began) / FLY_MS));
      show(between(from, to, t * t * (3 - 2 * t), area));
      if (t < 1) flight.current = requestAnimationFrame(step);
    };
    flight.current = requestAnimationFrame(step);
  }, [halt, show, size]);
  useEffect(() => halt, [halt]);
  useEffect(() => () => document.documentElement.removeAttribute("data-cm-title"), []);
  // The row written in stays on the part of the screen the on-screen keyboard leaves: the map pans, the
  // page does not scroll (a phone's browser scrolls it to show the field it focuses: put back).
  const inView = useCallback(() => {
    if (gesture.current) return; // fingers on the map: the view is theirs, keyboard up or not
    const id = typing.current, root = stageRef.current, row = id ? root?.querySelector<HTMLElement>(`.cm-slot[data-id="${CSS.escape(id)}"] .cm-say`) : null;
    if (!row || !root) return;
    if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
    const seen = window.visualViewport, top = (seen?.offsetTop ?? 0) + 56, foot = (seen ? seen.offsetTop + seen.height : window.innerHeight) - 8;
    const r = row.getBoundingClientRect(), box = root.getBoundingClientRect(), v = view.current;
    const dy = r.bottom > foot ? r.bottom - foot : r.top < top ? r.top - top : 0;
    const dx = r.right > box.right - 8 ? r.right - box.right + 8 : r.left < box.left + 8 ? r.left - box.left - 8 : 0;
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) { moved.current = true; show({ ...v, x: v.x + dx / v.k, y: v.y + dy / v.k }); }
  }, [show]);
  inViewRef.current = inView;
  useEffect(() => {
    const seen = window.visualViewport;
    seen?.addEventListener("resize", inView);
    seen?.addEventListener("scroll", inView);
    return () => { seen?.removeEventListener("resize", inView); seen?.removeEventListener("scroll", inView); };
  }, [inView]);
  // a zoom about a screen point: what is under it stays, also while the projects round it make room
  const zoomOn = useCallback((v: View, p: Point, factor: number): View => {
    const out = zoomAt(v, p.x, p.y, factor, bounds.current?.min ?? K_MIN);
    const now = input.current;
    const d = now ? slide(now.hubs, { x: v.x + p.x / v.k, y: v.y + p.y / v.k }, arranged(now, v.k).spread, arranged(now, out.k).spread) : { x: 0, y: 0 };
    return { ...out, x: out.x + d.x, y: out.y + d.y };
  }, []);
  useEffect(() => () => clearTimeout(resting.current), []);
  useEffect(() => () => clearTimeout(empty.current), []);
  useEffect(() => {
    const canvas = canvasRef.current, world = worldRef.current;
    if (!canvas || !world) return;
    fx.current = createFx(canvas, world, () => view.current, gate.current.flush);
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
      if (note) setNote(null); else if (composer) setComposer(null); else select(null);
    };
    const onEnter = (e: KeyboardEvent) => { // Enter acts on the selection, unless something else has the keys
      if (e.key !== "Enter" || !picked.current || (e.target as Element).closest("input, textarea, button, [role=button]")) return;
      tapRef.current(picked.current); // it looks the object up as the map is now
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keydown", onEnter);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("keydown", onEnter); };
  }, [note, composer]);
  // wheel and trackpad pinch: a native listener, React's cannot stop the page from zooming
  useEffect(() => {
    const el = stageRef.current, root = el?.parentElement; // the whole map: also what lies over the stage
    if (!el || !root) return;
    let box: DOMRect | null = null; // read once per resize: asked per wheel step it forces a style pass each time
    const watch = new ResizeObserver(() => { box = null; });
    watch.observe(el);
    const scrolls = (x: unknown) => /auto|scroll/.test(getComputedStyle(x as Element).overflowY);
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !wheelZooms(e.target as Element, root, e.deltaY, scrolls)) return; // a long draft scrolls itself
      e.preventDefault();
      halt(); setNote(null); setFocus(null); moved.current = true; // a zoom points at nothing: no dimming under it
      const r = (box ??= el.getBoundingClientRect()), step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY, p = { x: e.clientX - r.left, y: e.clientY - r.top };
      show(zoomOn(view.current, p, Math.exp(-step * (e.ctrlKey ? 0.01 : 0.0015))));
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => { watch.disconnect(); root.removeEventListener("wheel", onWheel); };
  }, [halt, show, zoomOn]);

  useLayoutEffect(showTitle, [here]);

  const readRef = useRef<(id: string) => void>(() => {});
  // the sidebar and the panel follow the selection (map-focus.ts)
  const tell = useRef<(id: string | null, row: string | null, byPerson: boolean) => void>(() => {});
  const selectRef = useRef<(id: string) => void>(() => {});
  const select = useCallback((id: string | null, row: string | null = null, byPerson = true) => { if (id) readRef.current(id); tell.current(id, row, byPerson); picked.current = id; pickedMember.current = row; setSelected(id); setMember(row); dirty.current = true; }, []);
  // #region what is on the map
  const raw = data?.objects ?? NONE.objects, links = data?.links ?? NONE.links;
  if (typing.current && data) lastAwake.set(typing.current, serverNow());
  // asked each render: a read marker changes without new data, and a window closes by the clock
  const states = raw.map((o) => {
    // a notice nobody has seen asks for the person as a question does; a stack asks for what is folded in it
    const own = statusOf(o, unread), chat = chatOf(o), held = o.items?.flatMap((m) => (m.open && !m.open.artifact ? [m.open.chat] : []));
    const { status, noticed } = askOf(own, chat ? [chat] : o.kind === "past-stack" ? held ?? [] : [], noticedChats);
    return { status, noticed, under: status !== own ? own : undefined, awake: awake({ ...o, status }, lastAwake, serverNow()) };
  });
  const stateSig = states.map((s) => s.status + (s.under ?? "") + (s.noticed ? "n" : "") + (s.awake ? "!" : "")).join();
  const { objects, byId, hubs, members, hubState } = useMemo(() => {
    const objects = raw.map((o, i) => {
      const { status, under, noticed, awake } = states[i], weight = under ? WEIGHTS.waiting : status === "ready" ? Math.max(o.weight, WEIGHTS.ready) : o.weight;
      return { ...o, status, under, noticed, weight, awake, sig: `${idOf(o)}|${status}|${under ?? ""}|${noticed}|${awake}` };
    });
    const byId = new Map(objects.map((o) => [o.id, o]));
    const hubs = objects.filter((o) => !o.group);
    const members = new Map<string, typeof objects>();
    for (const o of objects) if (o.group) members.get(o.group)?.push(o) ?? members.set(o.group, [o]);
    const hubState = new Map(hubs.map((h) => {
      const mine = [h, ...(members.get(h.id) ?? [])];
      return [h.id, { urgent: mostUrgent(mine.map((o) => o.status)), noticed: onlyNoticed(mine), cause: causeOf(mine) }];
    }));
    return { objects, byId, hubs, members, hubState };
  }, [raw, stateSig]);
  // a window closes by the clock: one timer for the next one due, none while none is
  const [, setAged] = useState(0);
  useEffect(() => {
    const now = serverNow();
    const due = Math.min(...objects.flatMap((o) => { const t = o.awake ? lastAwake.get(o.id) : undefined; return t !== undefined && t + AWAKE_MS > now ? [t + AWAKE_MS] : []; }));
    if (!Number.isFinite(due)) return;
    const timer = setTimeout(() => setAged((n) => n + 1), due - now + 50);
    return () => clearTimeout(timer);
  }, [objects, data]);
  // picking a finished chat reads it (the pill goes with it)
  readRef.current = (id) => { if (byId.get(id)?.group) { const seen = readsOf(objects, id); if (seen.length) onRead(seen); } };
  asking = useMemo(() => track(asking, [...objects.filter((o) => o.group), ...hubs.map((h) => ({ id: h.id, status: hubState.get(h.id)!.urgent, noticed: hubState.get(h.id)!.noticed }))], serverNow(), performance.now()), [objects, hubState]);
  // #endregion

  // #region layout: one, everything at its open size. Zoom never re-runs it, nor does a layer toggle (what is
  // hidden keeps its place); only a change of what there is does, and what has a place keeps it
  // The screen's shape, not the stage's: the room the composer takes (also where the map is opened again
  // beside it) is no new screen, and nothing is laid out or fitted again for it.
  const tall = window.innerHeight > window.innerWidth;
  const all = alive?.objects ?? NONE.objects, allLinks = alive?.links ?? NONE.links;
  const shape = useMemo(() => (!all.length ? "" : [...all.map((o) => `${o.id}<${o.group ?? ""}:${o.kind}:${hubSize(o).w}`).sort(), ...allLinks.map((l) => `${l.from}>${l.to}`).sort()].join(" ")), [all, allLinks]);
  const shown = useRef<GraphLayout | undefined>(kept?.laid);
  const cardSide = useRef(new Map<string, 1 | -1>()); // map-shared.ts cardSides
  const [sent, setSent_] = useState(0), placesV = sharedPlaces?.v ?? -1, laidV = useRef(placesV);
  const truly = useMemo(() => {
    if (!shape) return { hubs: new Map(), at: new Map() } as GraphLayout;
    if (restore.current && shown.current) return shown.current; // back on the map: exactly as it was left
    let stored: GraphLayout | undefined;
    // what this browser kept stands in where the server says nothing, and is what it is first told
    try { const read = readPlaces(localStorage.getItem(PLACES)); stored = read && { hubs: read.hubs, at: new Map(), mem: read.mem }; } catch (e) { console.error("[chatmap] places not read:", e); }
    if (laidV.current !== placesV) { laidV.current = placesV; settled.current.clear(); }
    let mine = shown.current ?? stored;
    if (!shown.current && stored?.mem) for (const o of all) if (o.group && stored.mem.has(o.id)) stored.at.set(o.id, { x: 0, y: 0 });
    mine = withShared(mine, sharedPlaces, all);
    const out = layoutGraph(clustersFor(all, allLinks, pins), LAYOUT_ASPECT, mine, settled.current);
    try { localStorage.setItem(PLACES, savePlaces(out, stored)); } catch (e) { console.error("[chatmap] places not kept:", e); }
    const beside = cardSides(out.hubs, sharedPlaces, all.filter((o) => o.card));
    cardSide.current = beside.sides;
    if (sharedPlaces) void sendPlaces({ ...unsent(out, sharedPlaces, all, new Set(pins.keys())), ...beside.unsent }, () => setSent_((n) => n + 1));
    // frames are spent sliding only for what moved by a pixel, or came into a circle that shows its members
    if (shown.current && relaid(shown.current, out, view.current.k, new Set(all.flatMap((o) => (o.group && stage.current!.built.get(o.id) ? [o.group] : []))), all)) tween.current = { from: last.current, began: performance.now() };
    return (shown.current = out);
  }, [shape, pinned, placesV, sent]);
  // what came back from the archive onto something else stands beside it, for the eye only (map-archive.ts)
  const { laid, nudged } = useMemo(() => {
    const here = came.size ? all.filter((o) => o.group && !o.card) : [];
    const boxes = new Map(here.flatMap((o) => { const l = slotOf(o); return l ? [[o.id, came.has(o.id) ? { ...l, pad: NAME_ROOM } : l] as const] : []; })); // its name is wider than its place
    const out = nudge(truly.at, new Set([...came].filter((id) => !pins.has(id))), boxes, new Map(here.map((o) => [o.id, o.group!])));
    return { laid: out.nudged.length ? { ...truly, at: out.at } : truly, nudged: out.nudged };
  }, [truly, came]);
  const fitted = useRef<boolean | null>(kept?.fitted ?? null); // the screen's shape the view was last fitted to
  const sizeFitted = useRef("");
  const aim = useRef<Aim | null>(kept?.aim ?? null), whole = useRef(kept?.whole ?? false); // aim: where a phone's first view looks, decided once and kept while upright; whole: Fit was pressed
  // where the hubs and their circles are at `k`; 0: as the far marks they are, each with its room round it
  const farDiscs = (): [string, Disc][] => [...laid.hubs].map(([id, h]) => [id, { x: h.x, y: h.y, r: farRadius(id) }]);
  const hubsAt = (k: number): [string, Disc][] => (k && input.current ? arranged(input.current, k).hubs.map((h) => [h.id, { x: h.x, y: h.y, r: h.R }]) : farDiscs());
  // the scene: every hub with at least the light round it
  const world = (k: number) => boundsOf(hubsAt(k).map(([id, h]) => discRect({ ...h, r: Math.max(h.r, farRadius(id)) })));
  // A fitted view keeps clear of the fixed controls on a narrow screen: menu and layers above, counts below.
  // on a phone, what the panel's sheet leaves of the stage, if it leaves any
  const inset = () => {
    if (size.w > NARROW) return { top: TOP_BAR, h: size.h - TOP_BAR };
    const sheet = document.querySelector(".mc-panel"), foot = sheet && stageRef.current ? sheet.getBoundingClientRect().top - stageRef.current.getBoundingClientRect().top : size.h;
    return { top: 56, h: foot > 200 && foot < size.h ? foot - 64 : size.h - 100 };
  };
  const fitClear = (rect: Rect, min: number, max: number): View => {
    const { top, h } = inset(), v = fitRect(rect, { w: size.w, h }, min, max);
    return { ...v, y: v.y - top / v.k };
  };
  const farK = size.w <= NARROW ? NARROW_FAR_K : FAR_K; // on a narrow screen things come out sooner (narrowOpen)
  // The whole map, everything still inside its project: what the first sight shows and what Fit goes back to.
  // The map spreads as it is zoomed out (the dials keep their size), so the zoom is looked for with that.
  const fits = useRef<{ laid: GraphLayout; w: number; h: number; view: View } | null>(null);
  const drawnFrom = useRef<GraphLayout | null>(null); // the layout the painter's input was made from
  const fitAll = (): View => {
    const had = fits.current;
    if (had && had.laid === laid && had.w === size.w && had.h === size.h) return had.view;
    // While a new layout renders, the painter still has the one before (at first: nothing at all): the far
    // places stand in, and nothing is kept.
    const ready = drawnFrom.current === laid, { top, h } = inset();
    const found = fitScene(ready ? world : () => world(0), { w: size.w, h }, farK), view_ = { ...found, y: found.y - top / found.k };
    if (ready) fits.current = { laid, w: size.w, h: size.h, view: view_ };
    return view_;
  };
  // The first sight. On a narrow upright screen not the whole map but what asks or works (map-first.ts). Decided
  // once, from the map's data alone: no notice and no later answer of the server moves the view.
  const firstView = (): View => {
    const all = fitAll(), now = input.current;
    if (size.w > NARROW || !tall || !now || drawnFrom.current !== laid) return all;
    const { top, h } = inset();
    if (!aim.current) {
      const objects = live?.objects ?? NONE.objects;
      const hubs = objects.flatMap((o): (PaintHub & FirstHub)[] => {
        const at = o.group ? undefined : laid.hubs.get(o.id);
        if (!at) return [];
        const inside = objects.filter((m) => m.group === o.id), status = mostUrgent([o, ...inside].map((m) => statusOf(m, unread)));
        return [{ id: o.id, chars: o.label.length, x: at.x, y: at.y, r: at.r, top: at.y, count: inside.filter((m) => !m.dim && !m.card).length, weight: o.weight,
          ring: o.load !== undefined, mark: !!o.image, status, lively: status === "busy" || status === "waiting", dials: !!kindOf(o.kind).rows && !!o.detail?.rows?.length }];
      });
      const marks = (k: number) => arrange({ hubs, items: [], size, narrow: true }, k).hubs;
      const scene = (k: number) => boundsOf(marks(k).map((c) => discRect({ x: c.x, y: c.y, r: Math.max(c.R, farRadius(c.id)) })));
      const fit = fitScene(scene, { w: size.w, h }, farK).k;
      const floor = zoomFloor((k) => k * arrange({ hubs, items: [], size, narrow: true }, k).spread, fit, farK);
      aim.current = firstAim(hubs, (k) => new Map(marks(k).map((c) => [c.id, { x: c.x, y: c.y }])), { w: size.w, h }, floor, farK);
    }
    const { x, y, k } = aim.current;
    return { x: x - size.w / 2 / k, y: y - (top + h / 2) / k, k };
  };
  // no further out than the whole scene, and never so far off it that the screen is empty
  bounds.current = laid.hubs.size ? { scene: world, min: fitAll().k } : null;
  const roleOf = useMemo(() => roles(objects, links), [objects, links]);
  // Where the map has spread to at `k`, for what stands in this hub.
  const shift = (id: string, k: number): Point => {
    const h = laid.hubs.get(id), s = input.current ? arranged(input.current, k).spread - 1 : 0;
    return h ? { x: h.x * s, y: h.y * s } : { x: 0, y: 0 };
  };
  const area = () => ({ w: size.w - 2 * PAD.side, h: size.h - PAD.top - PAD.bottom });
  // The view that shows a hub's circle filled with what is in it, or one object in it: at the zoom where its
  // coming out is complete.
  const target = (hub: string, object?: string): View | null => {
    const h = laid.hubs.get(hub);
    if (!h) return null;
    const o = object ? byId.get(object) : undefined, p = object ? laid.at.get(object) : undefined, l = o ? slotOf(o) : null;
    if (o && p && l) {
      // the spread goes with the zoom: the view is worked out again at the zoom it lands on
      const least = l.circle ? 0.5 : (l.shape === "window" ? FORM[1] : Math.max(READ, BLOOM[roleOf.get(o.id)?.role ?? "member"][1])) / boost(h.r);
      const over = l.circle ? 70 : PILL_ROOM, at = (k: number) => { const d = shift(hub, k); return { x: p.x + d.x, y: p.y + d.y - over, w: l.w, h: l.h + over }; };
      const first = fitClear(at(1), least, Math.max(least, l.circle ? 1.6 : 1.1));
      return fitClear(at(first.k), least, Math.max(least, l.circle ? 1.6 : 1.1));
    }
    const circle = (k: number): Disc => hubsAt(k).find(([id]) => id === hub)?.[1] ?? h;
    let k = 0.6;
    for (let i = 0; i < 4; i++) { const r = circle(k).r, a = area(); k = Math.min(FLY_MOST, Math.max(FLY_LEAST, Math.min(a.w, a.h) / (2 * r))); }
    return fitClear(discRect(circle(k)), k, k);
  };
  tell.current = (id, row, byPerson) => {
    const [stack, item] = row?.split("\t") ?? [];
    const chat = chatFocus(id ? byId.get(id) : undefined, row ? (lists.get(stack) ?? byId.get(stack)?.items)?.find((i) => i.id === item) : undefined);
    setPickedChat(chat);
    onFocus(chat, byPerson);
  };
  selectRef.current = (id) => { if (picked.current !== id) select(id); };
  const zoomTo = (hub: string, object?: string) => {
    const v = target(hub, object);
    if (!v) return;
    moved.current = true; flyingUntil.current = performance.now() + FLY_MS + 100;
    fly(v);
  };
  const flyingUntil = useRef(0);
  // A tap on a project that is marked Waiting or Ready goes straight to the chat it is about, and the next
  // tap on it to the next one. false: the project asks for nothing, and does what it always did.
  const visited = useRef<{ hub: string; id: string } | null>(null);
  const goAsking = (hub: string): boolean => {
    const want = hubState.get(hub)?.urgent;
    if (want !== "waiting" && want !== "ready") return false;
    const id = nextOf(queueOf(objects, hub, want, asking), visited.current?.hub === hub ? visited.current.id : null);
    if (!id) return false;
    visited.current = { hub, id };
    if (data) lastAwake.set(id, serverNow());
    if (want === "ready") { const done = readsOf(objects, hub); if (done.length) onRead(done); }
    select(id); setNote(null); setFound(null);
    zoomTo(hub, id);
    return true;
  };
  // a new object brought into view with as little movement as shows it
  const reveal = (id: string) => {
    const o = byId.get(id), p = laid.at.get(id), slot = o ? slotOf(o) : null, h = laid.hubs.get(o?.group ?? "");
    if (!p || !slot || !h) return;
    const v = view.current, k = Math.max(v.k, READ / boost(h.r)), by = shift(o!.group!, k), x = p.x + by.x + slot.w / 2, y = p.y + by.y + slot.h / 2, sx = (x - v.x) * v.k, sy = (y - v.y) * v.k;
    const seen = k === v.k && sx > 60 && sx < size.w - 60 && sy > 80 && sy < size.h * 0.55;
    if (!seen) { moved.current = true; fly({ x: x - size.w / 2 / k, y: y - size.h / 2 / k, k }); }
  };
  // the last of the map, for the way back
  const leave = useRef<() => void>(() => {});
  leave.current = () => {
    if (live && shown.current && fitted.current !== null) kept = { data: live, view: view.current, laid: shown.current, size, fitted: fitted.current, moved: moved.current, aim: aim.current, whole: whole.current };
  };
  useEffect(() => () => leave.current(), []);
  // #endregion

  useEffect(() => {
    if (!at) return;
    moved.current = true; halt();
    if (places.current?.laid.hubs.size) { restore.current = null; show(at.view); }
    else if (restore.current) restore.current = { ...restore.current, view: at.view };
  }, [at]);
  // Fit: what has gone leaves no gap any more, and the view has all of it
  const tidy = () => {
    moved.current = false; whole.current = true; restore.current = null; setTidied((n) => n + 1); // the view only: nothing is placed again
    if (shown.current) shown.current = { hubs: shown.current.hubs, at: new Map() };
    settled.current.clear(); keep.current.k = 0; dirty.current = true;
  };
  const fitted_ = useRef(fit);
  useEffect(() => {
    if (fit === fitted_.current) return;
    fitted_.current = fit;
    if (laid.hubs.size) tidy();
  }, [fit]);

  // #region pointers
  // the stage does not move while a pointer is down: read then, not at every move (a read after a write lays out)
  const stageBox = useRef<DOMRect | null>(null);
  const local = (e: React.PointerEvent): Point => { const r = (gesture.current && stageBox.current) || stageRef.current!.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    tapped.current = null;
    const el = e.target as Element;
    if (gesture.current) gesture.current.pinched = true; // a second finger, wherever it lands: no tap
    // the "+" and a window's input row take their own; a second finger still makes it a pinch
    if (el.closest("button, .cm-say")) {
      if (gesture.current) joined(gesture.current, e.pointerId, local(e)); else if (e.pointerType === "touch") parked.current = { id: e.pointerId, p: local(e) };
      return;
    }
    halt(); dismissed.current = !!note || !!typing.current; setNote(null); // the tap that leaves a row does nothing else
    clearTimeout(empty.current);
    e.currentTarget.setPointerCapture(e.pointerId);
    stageBox.current = e.currentTarget.getBoundingClientRect();
    const p = local(e);
    if (!gesture.current && parked.current) gesture.current = pressed(parked.current.id, parked.current.p, null, { x: 0, y: 0 });
    const g = gesture.current;
    if (g) { clearTimeout(hold.current); joined(g, e.pointerId, p); setDrag(null); return; }
    const node = el.closest("[data-drag]")?.getAttribute("data-drag") ?? null;
    const hub = node ? laid.hubs.get(byId.get(node)?.group ?? "") : undefined, spot = node ? laid.at.get(node) : undefined;
    gesture.current = pressed(e.pointerId, p, hub && spot ? node : null, spot ?? { x: 0, y: 0 });
    const tap = el.closest("[data-tap]")?.getAttribute("data-tap");
    onName.current = !!el.closest(".cm-name, .cm-badge");
    if (tap) tapped.current = { tap, at: p };
    downAt.current = e.timeStamp;
    clearTimeout(hold.current);
    setFocus(null);
    const held = tap && /^(object|title):/.test(tap) ? tap.slice(tap.indexOf(":") + 1) : null;
    if (held && e.pointerType !== "mouse") hold.current = setTimeout(() => { setFocus(held); tapped.current = null; if (gesture.current) gesture.current.moved = true; }, HOLD_MS);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g && e.pointerType === "mouse") point(e);
    if (!g?.at.has(e.pointerId)) return;
    const m = moved_(g, e.pointerId, local(e)), v = view.current;
    if (m.do === "none") return;
    clearTimeout(hold.current);
    if (m.do === "drag") { setDrag({ id: m.node, x: g.origin.x + m.dx / v.k, y: g.origin.y + m.dy / v.k }); return; }
    moved.current = true;
    if (m.do === "pan") show({ ...v, x: v.x - m.dx / v.k, y: v.y - m.dy / v.k });
    else show(zoomOn({ ...v, x: v.x - (m.to.x - m.from.x) / v.k, y: v.y - (m.to.y - m.from.y) / v.k }, m.to, m.factor));
  };
  const onPointerEnd = (e: React.PointerEvent) => {
    if (parked.current?.id === e.pointerId) parked.current = null;
    const g = gesture.current;
    if (!g || !lifted(g, e.pointerId)) return;
    gesture.current = null;
    clearTimeout(hold.current);
    if (e.pointerType !== "mouse") setFocus(null); // a finger that is gone holds nothing
    if (drag) { // it stays where it was let go
      const o = byId.get(drag.id), hub = laid.hubs.get(o?.group ?? ""), l = o ? slotOf(o) : null;
      if (hub && l) {
        pins.set(drag.id, { x: drag.x + l.w / 2 - hub.x, y: drag.y + l.h / 2 - hub.y });
        moved.current = true; setPinned((n) => n + 1);
      }
      setDrag(null);
    }
    if (e.type !== "pointerup" || !isTap(g, local(e), e.timeStamp - downAt.current, e.pointerType)) { lastTap.current = null; tapped.current = null; return; }
    // a finger on a far disc, or just beside it: that project, whichever target it came down on. A name stays its own
    if (e.pointerType !== "mouse" && !dismissed.current && !onName.current && (!tapped.current || tapped.current.tap.startsWith("hub:"))) {
      const at = local(e), near = discAt(at);
      if (near) tapped.current = { tap: "hub:" + near, at };
    }
    if (tapped.current) { lastTap.current = null; return; }
    const p = local(e), last = lastTap.current, t = e.timeStamp;
    // a wire under the finger: after every object, before the empty space
    const wire = !dismissed.current && t - downAt.current < TAP_MS ? wireAt(p, e.pointerType === "mouse" ? HIT_MOUSE : HIT_TOUCH) : null;
    if (wire) { lastTap.current = null; tapped.current = { tap: "wire:" + wireKey(wire), at: p }; return; }
    const border = !dismissed.current && t - downAt.current < TAP_MS ? borderAt(painted.current?.regions ?? [], view.current, size, p, e.pointerType === "mouse" ? HIT_MOUSE : HIT_TOUCH) : null;
    if (border) { lastTap.current = null; tapped.current = { tap: "hub:" + border, at: p }; return; }
    // from far out, inside the outline round a project's live chats is the project
    const far = !dismissed.current && t - downAt.current < TAP_MS ? painted.current?.regions?.find((o) => o.mark && Math.hypot(p.x / view.current.k + view.current.x - o.x, p.y / view.current.k + view.current.y - o.y) <= o.r) : undefined;
    if (far) { lastTap.current = null; tapped.current = { tap: "hub:" + far.id, at: p }; return; }
    if (last && t - last.t < DOUBLE_MS && Math.hypot(p.x - last.x, p.y - last.y) < DOUBLE_PX) { lastTap.current = null; moved.current = false; tidy(); return; }
    lastTap.current = { t, x: p.x, y: p.y };
    if (t - downAt.current >= TAP_MS || dismissed.current) return; // the tap that closes a note does nothing else
    const nothing = tapEmpty(picked.current ?? pickedMember.current);
    select(nothing.selected);
    if (!nothing.act) { lastTap.current = null; return; } // it only let go
    const v = view.current, at = { x: v.x + p.x / v.k, y: v.y + p.y / v.k };
    empty.current = setTimeout(() => compose(at), DOUBLE_MS); // a second tap in that time means "show all"
  };
  // A tap on empty space: a new chat where it was. An open, empty box moves there or closes.
  const compose = (at: Point) => {
    const circles = new Map(painted.current?.regions?.map((o) => [o.id, o]) ?? []);
    const can = hubsAt(view.current.k).map(([id, h]): [string, Disc] => [id, circles.get(id) ?? h]).filter(([id]) => { const o = byId.get(id); return o && kindOf(o.kind).compose; });
    const home = can.find(([id]) => id === HOME_HUB)?.[0] ?? null, to = hubUnder(at, can, home);
    setComposer((open) => (!open ? to : draftText(open) ? open : open === to ? null : to));
  };
  // the projects that are still marks, as drawn on the screen
  const discAt = (p: Point): string | null => {
    const now = input.current, v = view.current;
    return now ? nearestDisc(p, arranged(now, v.k).hubs.filter((h) => h.born < 0.5).map((h) => ({ id: h.id, x: (h.x - v.x) * v.k, y: (h.y - v.y) * v.k, r: h.markR * v.k }))) : null;
  };
  const wireAt = (p: Point, tol: number) => (painted.current ? hitWire(painted.current.wires, painted.current.covers, view.current, p, tol) : null);
  const point = (e: React.PointerEvent) => {
    const el = (e.target as Element).closest("[data-tap]")?.getAttribute("data-tap");
    const wire = el ? null : wireAt(local(e), HIT_MOUSE), next = el?.startsWith("wire:") ? el.slice(5) : wire ? wireKey(wire) : null;
    if (next === hot.current) return;
    hot.current = next; dirty.current = true;
    stageRef.current!.style.cursor = next ? "pointer" : "";
  };
  // To the far end of a wire, the way a chat picked in the sidebar is gone to; the same wire again: back.
  const along = (key: string, at: Point) => {
    const back = flown.current, v = view.current;
    if (back?.wire === key && Math.abs(v.x - back.to.x) * v.k < 40 && Math.abs(v.y - back.to.y) * v.k < 40 && Math.abs(v.k / back.to.k - 1) < 0.05) {
      flown.current = null; moved.current = true; setFound(null); fly(back.from); return;
    }
    const wire = painted.current?.wires.find((w) => wireKey(w) === key);
    const far = wire && side.current.has(wire.from) !== side.current.has(wire.to) ? (side.current.has(wire.from) ? wire.to : wire.from) : wire ? flyEnd(wire, v, size, at) : undefined;
    const o = far ? byId.get(far) : undefined;
    if (!o) return;
    if (!o.group && goAsking(o.id)) return;
    const to = o.group ? target(o.group, o.id) : target(o.id);
    if (!to) return;
    flown.current = { wire: key, from: v, to: keepIn(to, world(to.k), size) }; flyingUntil.current = performance.now() + FLY_MS + 100;
    onJump(v, flown.current.to, chatFocus(o));
    hot.current = null;
    select(o.id);
    lastAwake.set(o.id, serverNow());
    moved.current = true; fly(to); setFound(o.id);
  };
  const openObject = (id: string, at: Point) => {
    const o = byId.get(id);
    if (!o) return;
    if (act(tapAction(o), at)) return;
    if (o.group) zoomTo(o.group, id);
    else if (!goAsking(o.id)) zoomTo(o.id);
  };
  // false: nothing to open or show, only to go to
  const act = (a: ReturnType<typeof tapAction>, at: Point): boolean => {
    if (a.do === "panel") onPanel(a.sub ? subFocus(a.chat, a.sub) : a.chat, a.at, a.name);
    else if (a.do === "view") void onView(a.chat, a.artifact).then((why) => { if (why) setNote({ rows: [{ label: a.label, value: why }], ...at }); });
    else if (a.do === "info") setNote({ rows: a.rows, ...at });
    return a.do !== "zoom";
  };
  // a row of a stack's window; from too far to read it, the tap goes to the window instead
  const openItem = (key: string, at: Point) => {
    const [stack, item] = key.split("\t"), o = byId.get(stack), row = (lists.get(stack) ?? o?.items)?.find((i) => i.id === item);
    if (!o || !row) return;
    if (view.current.k < ROW_K) { openObject(stack, at); return; }
    const it = itemObject(o, row), a = tapAction(it);
    if (a.do !== "panel") { act(a, at); return; }
    // a past chat follows a window's rule: picked first, then its composer
    const step = tapStep(pickedMember.current, key, "object", it);
    select(null, key); setNote(null); // the row only: the stack is not looked at as one thing
    if (step.act) act(step.act, at);
  };
  // A tap on a pinned card is a tap on its chat; a chat that is not on the map opens beside it at once.
  const tapCard = (id: string, at: Point) => {
    const card = byId.get(id)?.card;
    if (!card) return;
    const chat = objects.find((o) => chatOf(o) === card.chat);
    if (!chat) { act(tapAction(byId.get(id)!), at); return; }
    const step = tapStep(picked.current, chat.id, "object", chat);
    select(step.selected); setNote(null);
    if (step.act) openObject(chat.id, at);
  };
  const tapRef = useRef<(id: string) => void>(() => {}), zoomRef = useRef<(id: string) => void>(() => {});
  tapRef.current = (id) => (byId.get(id)?.card ? tapCard(id, { x: 0, y: 0 }) : openObject(id, { x: 0, y: 0 }));
  zoomRef.current = (id) => { if (!goAsking(id)) zoomTo(id); };
  const onTap = useCallback((id: string) => tapRef.current(id), []), onZoom = useCallback((id: string) => zoomRef.current(id), []);
  // Acted on the click, not on the lifted finger: else the click that follows lands on what opens.
  const onClick = () => {
    const hit = tapped.current;
    tapped.current = null;
    if (!hit) return;
    const cut = hit.tap.indexOf(":"), what = hit.tap.slice(0, cut), id = hit.tap.slice(cut + 1);
    // a project opens, with what its mark is about picked out; the mark itself goes to that chat.
    // an object is selected first; a tap on the selected one does what it does (map-tap.ts tapStep)
    if (what === "object" || what === "title") {
      const o = byId.get(id);
      if (!o) return;
      const step = tapStep(picked.current, id, what, o);
      // going into a circle is not looking at one thing: nothing stays selected
      select(step.act && slotOf(o)?.circle ? null : step.selected); setNote(null);
      if (step.act) openObject(id, hit.at);
      return;
    }
    if ((what === "hub" || what === "badge") && goAsking(id)) return;
    if (what === "hub") {
      const next = tapObject(picked.current, id);
      select(next.act ? null : next.selected); setNote(null);
      if (!next.act) return;
    }
    if (what === "wire") along(id, hit.at);
    else if (what === "item") openItem(id, hit.at);
    else if (what === "card") tapCard(id, hit.at);
    else if (what === "hub") { zoomTo(id); setFound(hubState.get(id)?.cause?.id ?? null); }
    else if (what === "badge") zoomTo(id); // a pill that is on its way out
    else if (what === "area") { if (byId.get(id) && kindOf(byId.get(id)!.kind).compose) setComposer(id); }
    else if (what === "stack") zoomTo(byId.get(id)?.group ?? "", id);
    else openObject(id, hit.at);
  };
  // #endregion

  // #region scene: what the painter has to draw
  const composing = composer ? byId.get(composer) : undefined;
  const hover = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse" || gesture.current) return;
    if (e.type === "pointerleave") { setFocus(null); if (hot.current) { hot.current = null; dirty.current = true; } return; } // off the map: everything readable again
    const tap = (e.target as Element).closest("[data-tap]")?.getAttribute("data-tap");
    setFocus(tap && /^(object|title):/.test(tap) ? tap.slice(tap.indexOf(":") + 1) : null);
  };
  // #region going to an object named from outside
  const hits = useMemo(() => matching(objects, query), [objects, query]);
  const took = useRef({ go: 0, enter });
  const [went, setWent] = useState(0);
  useEffect(() => {
    if (!goTo || goTo.n === took.current.go) return;
    took.current.go = goTo.n; wanted.current = goTo; setWent(goTo.n);
  }, [goTo]);
  useEffect(() => {
    if (enter === took.current.enter) return;
    took.current.enter = enter;
    if (hits[0]) { wanted.current = { id: hits[0], n: enter }; setWent((n) => n + 1); }
  }, [enter]);
  useEffect(() => {
    const want = wanted.current;
    if (!want || !data || !laid.hubs.size) return;
    if (!want.id) { wanted.current = null; select(null, null, false); return; } // Back to where nothing was picked
    const named = (x: MapObject) => x.id === want.id || (!x.card && opens(want.id, x.open));
    const known = live?.objects.find(named) ?? [...revealed.values()].find(named); // also one brought back that the server let go
    const o = objects.find((x) => x.id === (known?.id ?? want.id));
    // what it is of is not shown while its layer is off
    const layer = kindOf((known ?? o)?.kind ?? (want.row ? "branch-stack" : "chat")).layer;
    if (layer && hidden.has(layer)) { toggle(layer); return; }
    if (!o) {
      if (parseSub(want.id) && !known) { wanted.current = null; select(null, null, false); return; } // over, and gone from the map: the panel shows it all the same
      if (want.row) {
        // folded in a stack: to the stack, its row picked
        const stack = objects.find((x) => x.id === want.row!.split("\t")[0]);
        if (!stack) return;
        wanted.current = null;
        lastAwake.set(stack.id, serverNow());
        zoomTo(stack.group ?? "", stack.id); select(null, want.row, !want.quiet);
      } else if (!known && asked !== want.id) setAsked(want.id); // an old chat: the server is asked for it
      return;
    }
    wanted.current = null;
    lastAwake.set(o.id, serverNow()); // shown as a window or card while looked at
    if (want.stay) reveal(o.id); else if (o.group) { zoomTo(o.group, o.id); select(o.id, null, !want.quiet); } else if (!want.plain && goAsking(o.id)) return; else zoomTo(o.id);
    setFound(o.id);
  }, [went, data, laid]);
  useEffect(() => { if (asked && wanted.current?.id !== asked) setAsked(null); }, [asked, selected, went]);
  useEffect(() => {
    if (!found) return;
    const t = setTimeout(() => setFound(null), FOUND_MS);
    return () => clearTimeout(t);
  }, [found]);
  const markedSig = [...hits, ...(found ? [found] : [])].join();
  // #endregion

  // #region light: what the canvas draws under the nodes, and the painter's input. Worked out again only when
  // something in it changed: a render of the page around the map costs the map next to nothing
  const { input: next, itemNodes } = useMemo(() => {
    const marked = new Set([...hits, ...(found ? [found] : []), ...(selected ? [selected] : [])]);
    const shown = selected ?? focus, mine = sideOf(selected, objects);
    side.current = mine;
    const real = [...links.filter((l) => !linkOf(l.kind).faint && !isMembership(byId, l.from, l.to) && drawnLink(l, selected)), ...(data?.events ?? [])];
    const lit = shown ? neighbours(shown, real) : null;
    if (lit) for (const id of mine) { lit.add(id); for (const n of neighbours(id, real)) lit.add(n); }
    // where an object is, drawn or dragged, as a centre
    const centre = (id: string): Point | null => {
      const o = byId.get(id), p = drag?.id === id ? drag : laid.at.get(id), l = o ? slotOf(o) : null;
      return p && l ? { x: p.x + l.w / 2, y: p.y + l.h / 2 } : null;
    };
    const items = objects.flatMap((o): (PaintItem & { o: typeof o; look: Look })[] => {
      const look = o.group ? lookAt(o) : null, c = o.group ? centre(o.id) : null, kind = kindOf(o.kind);
      if (!look || !c) return [];
      const window_ = look.shape === "window", r = roleOf.get(o.id)!, full = slotOf(o)!;
      return [{ o, look, id: o.id, hub: o.group!, chars: o.label.length, kindChars: subOf(o).length, role: r.role, from: r.from, live: inUse(o) || ((!!o.open || !!o.inner) && o.kind === "chat" && !o.dim && (o.status === "busy" || o.status === "waiting" || o.status === "ready")), dot: inUse(o) ? DEVICE_DOT : undefined, x: c.x, y: c.y, w: full.w, h: full.h, window: window_, morph: full.shape === "window",
        ring: o.load !== undefined, circle: look.circle ? look.w / 2 : undefined, disc: (kind.node?.disc ?? 0) * (o.inner ? INNER : 1) || look.disc || 44, grow: look.grow[0] + (look.grow[1] - look.grow[0]) * o.weight, weight: o.weight, ...(o.card ? { card: o.card.importance, arc: o.card.kind === "progress", side: cardSide.current.get(o.id) } : {}), dim: !!o.dim, status: o.status, noticed: o.noticed, ...(look.circle ? { held: stackCount(o) } : {}) }];
    });
    const piles = new Set(items.filter((i) => i.from && (i.role === "worker" || i.role === "deep")).map((i) => i.from!));
    // a branch just merged: how far it is from the branch that took it
    const mergedInto = new Map((data?.events ?? []).flatMap((e): [string, Point][] => {
      const a = e.kind === "merge" && serverNow() - e.ts < MERGE_SHOWN_MS ? centre(e.from) : null, b = a ? centre(e.to) : null;
      return a && b ? [[e.from, { x: b.x - a.x, y: b.y - a.y }]] : [];
    }));
    const active = new Set(objects.filter((o) => o.status === "busy" || o.status === "waiting").map((o) => o.id)); // their wires are brighter
    for (const p of pulses) { active.add(p.event.from); active.add(p.event.to); }
    const lit_ = flowing(flows, serverNow()).filter(([a, b]) => byId.has(a) && byId.has(b));
    for (const [a, b] of lit_) { active.add(a); active.add(b); }
    const paintHubs = hubs.flatMap((h): PaintHub[] => {
      const at = laid.hubs.get(h.id);
      return at ? [{ id: h.id, chars: h.label.length, x: at.x, y: at.y, r: at.r, top: at.y, count: (members.get(h.id) ?? []).filter((o) => !o.dim && !o.card).length, weight: h.weight,
        ring: h.load !== undefined, mark: !!h.image, load: h.load, status: hubState.get(h.id)!.urgent, noticed: hubState.get(h.id)!.noticed, lively: active.has(h.id) || (members.get(h.id) ?? []).some((o) => active.has(o.id)), dials: !!kindOf(h.kind).rows && !!h.detail?.rows?.length, ...(h.color ? { tint: projectFxTint(h.id, h.color, tintOf) } : {}) }] : [];
    });
    const groupOf = (id: string) => byId.get(id)?.group ?? id;
    const link = (a: string, b: string, alpha: number, tint: string, tie: boolean, back = false): PaintLink => {
      const on = a === focus || b === focus || mine.has(a) !== mine.has(b);
      return { a, b, tie, back, tint, alpha: !shown ? alpha : on ? 0.9 : alpha * 0.15, width: on ? 2 : 1.1, cross: groupOf(a) !== groupOf(b), focused: on || marked.has(a) || marked.has(b) };
    };
    // each object's line to what holds it, and any stronger tie
    const known = links.filter((l) => byId.has(l.from) && byId.has(l.to) && !isMembership(byId, l.from, l.to) && drawnLink(l, selected)), top = topLinks(known);
    const ties = [...new Set([...known.filter((l) => !byId.get(l.from)!.group && !byId.get(l.to)!.group), ...top.values(), ...known.filter((l) => !linkOf(l.kind).faint)])];
    const paintLinks: PaintLink[] = ties.map((l) => link(l.from, l.to, (l.kind === "holds" ? 0.34 : l.kind === "waits" ? 0.12 : linkOf(l.kind).faint ? 0.1 : 0.18) * (active.has(l.from) || active.has(l.to) ? 2 : 1), projectFxTint(groupOf(l.to), byId.get(groupOf(l.to))?.color, tintOf), true));
    for (const [a, b] of lit_) if (!isMembership(byId, a, b)) paintLinks.push(link(a, b, 0.32, "--accent", false)); // traffic going on: steady
    // one that stands aside from its place is tied to its project, to say whose it is
    for (const id of nudged) { const o = byId.get(id); if (o?.group) paintLinks.push(link(o.group, id, 0.4, projectFxTint(o.group, byId.get(o.group)?.color, tintOf), true)); }
    // a message's wire stays a minute, then only shows while one of its ends is pointed at
    for (const m of wires(data?.events ?? [])) {
      if (isMembership(byId, m.a, m.b)) continue;
      const held = serverNow() - m.ts < HELD_MS;
      if (held || m.a === shown || m.b === shown) paintLinks.push({ ...link(m.a, m.b, 0.14, "--accent", false, m.back), ...(held ? { until: m.ts + HELD_MS } : {}) });
    }
    const tintOfKind: Record<string, string> = { read: "--cm-p4", merge: "--cm-p2", write: "--accent" };
    const paintSparks = pulses.map((p): PaintSpark => ({ key: p.key, group: groupOf(p.event.from), from: p.event.from, to: p.event.to, born: p.born, tint: tintOfKind[p.event.kind] ?? "--accent" }));
    // the objects' own elements: the same ones while nothing of theirs changed, so a render stops at them
    const itemNodes = items.map(({ o }) => {
      const into = mergedInto.get(o.id), flags = [piles.has(o.id), !!lit?.has(o.id), marked.has(o.id), selected === o.id] as const;
      const row = member?.startsWith(o.id + "\t") ? member.slice(o.id.length + 1) : undefined;
      const hubColor = o.group ? byId.get(o.group)?.color : o.color;
      return <Item key={o.id} object={o} status={o.status} label={subOf(o)} member={row} hubColor={hubColor} pile={flags[0]} lit={flags[1]} found={flags[2]} picked={flags[3]} into={into} onTap={onTap}
        sig={`${o.sig}|${flags.map(Number).join("")}|${row ?? ""}|${hubColor ?? ""}|${into ? `${into.x},${into.y}` : ""}`} />;
    });
    const calls: Record<MapStatus, number> = { waiting: 5, ready: 4, busy: 3, idle: 1, off: 1, held: 1, free: 1 };
    const names = new Map(objects.map((o): [string, EndName] => [o.id, { label: o.label, group: o.group ?? o.id, rank: active.has(o.id) ? Math.max(2, calls[o.status]) : calls[o.status] }]));
    const arrived = new Map([...asking].map(([id, a]) => [id, a.born]));
    const input: PaintInput = { keep: keep.current, arrived, names, items, hubs: paintHubs, links: paintLinks, sparks: paintSparks, marked, active, size, narrow: size.w <= NARROW, now: 0, held: HELD_MS, at: 0, rest: false, ease: ease.current };
    return { input, itemNodes };
  }, [objects, links, laid, drag, focus, selected, member, markedSig, pulses, data?.events, size, hubState]);
  useLayoutEffect(() => {
    const first = !input.current;
    input.current = next;
    drawnFrom.current = laid;
    dirty.current = true; // placed by the loop, before the next picture
    if (first) frame(performance.now());
  }, [next]);
  // after the painter's input: the first sight is fitted to where things are drawn, as Fit is
  useLayoutEffect(() => {
    places.current = { laid, size };
    if (!laid.hubs.size) return;
    const back = restore.current;
    if (back) { restore.current = null; show(back.view); return; }
    // a keyboard coming up is not a new screen
    if (beside.current) fitted.current = tall; // room given to the composer is no new screen: the view stays
    const screen = `${size.w}x${size.h}`, other = sizeFitted.current !== screen;
    if (!typing.current && (fitted.current !== tall || (!moved.current && other))) {
      if (fitted.current !== tall) { aim.current = null; whole.current = false; } // the screen was turned: looked for anew
      fitted.current = tall; halt(); show(whole.current ? fitAll() : firstView());
    }
    sizeFitted.current = screen;
  }, [laid, size.w, size.h]);
  // after a Fit press: to all of what the new places make
  useEffect(() => { if (tidied) fly(fitAll()); }, [tidied]);
  // What is written to in the composer is selected and stays where it can be seen: the zoom is left, and the
  // map moves only as far as shows it beside the panel (above the sheet, on a phone).
  const panelKey = panel ? (panelFocus(panel) ?? ("circle" in panel ? `new ${panel.circle}` : null)) : null, ready = !!laid.hubs.size;
  useLayoutEffect(() => {
    if (!panel) { const t = setTimeout(() => { beside.current = false; }, 500); return () => clearTimeout(t); }
    const root = stageRef.current;
    if (!ready || !root || !data) return;
    // a flight picked just now (a row, a jump) places it: no pan of this one's own stops it
    const inIt = panelFocus(panel);
    const flying = performance.now() < flyingUntil.current || (!!goTo && goTo.id === inIt && goTo.n !== took.current.go);
    moved.current = true; if (!flying) halt();
    // what shows of an object: its window, else its node and the name under it
    const shownOf = (id: string): Element[] => {
      const of = (q: string) => [...root.querySelectorAll(`.cm-slot[data-id="${CSS.escape(id)}"] ${q}`)].filter((e) => e.getBoundingClientRect().width), frame = of(".cm-frame");
      return [...(frame.length ? frame : of(":is(.cm-face > *, .cm-label > .cm-name)")), ...of(".cm-pill:not(.gone)")];
    };
    let el: Element[] = [];
    if (!("circle" in panel)) {
      const id = panelFocus(panel)!, mine = (o: MapObject["open"]) => opens(id, o);
      const o = objects.find((x) => !x.card && mine(x.open)) ?? objects.find((x) => x.items?.some((m) => mine(m.open)));
      if (o) {
        lastAwake.set(o.id, serverNow());
        const row = mine(o.open) ? undefined : o.items?.find((m) => mine(m.open));
        if (row) select(null, `${o.id}\t${row.id}`, false); else if (picked.current !== o.id) select(o.id, null, false);
        const dot = row ? root.querySelector(`.cm-member[data-chat="${CSS.escape(id)}"]`) : null;
        el = dot ? [dot] : shownOf(o.id);
      } else if (parseSub(id)) select(null, null, false); // nothing of it is on the map: no other object looks selected
    } else {
      const hub = hubs.find((h) => kindOf(h.kind).compose?.(h.id) === panel.circle);
      if (hub) el = shownOf(hub.id);
    }
    const around = () => {
      const all = el.map((e) => e.getBoundingClientRect()).filter((r) => r.width);
      return all.length ? { left: Math.min(...all.map((r) => r.left)), top: Math.min(...all.map((r) => r.top)), right: Math.max(...all.map((r) => r.right)), bottom: Math.max(...all.map((r) => r.bottom)) } : null;
    };
    const before = around();
    if (flying || typing.current) return;
    const t = setTimeout(() => {
      const r = around() ?? before, sheet = document.querySelector<HTMLElement>(".mc-panel");
      if (!r) return;
      const box = root.getBoundingClientRect(), foot = sheet && getComputedStyle(sheet).position === "fixed" ? sheet.getBoundingClientRect().top : box.bottom;
      if (r.left >= box.left && r.top >= box.top + TOP_BAR + PILL_ROOM - 12 && r.right <= box.right - 8 && r.bottom <= foot - 8) return; // already clear of it and of the controls
      const d = panToSee(r, { left: box.left + 8, right: box.right - 8, top: box.top + TOP_BAR + PILL_ROOM - 12, bottom: foot - 8 }), v = view.current;
      if (d.x || d.y) fly({ ...v, x: v.x + d.x / v.k, y: v.y + d.y / v.k });
    }, 80);
    return () => clearTimeout(t);
  }, [panelKey, ready]);
  // a message's wire fades with the clock, with nothing else to draw it again
  useEffect(() => {
    const t = setInterval(() => { if (input.current?.links.some((l) => l.until && l.until > serverNow() - FADE_MS)) dirty.current = true; }, FADE_MS);
    return () => clearInterval(t);
  }, []);
  // #endregion

  const cardEnv = useMemo<CardEnv>(() => ({ now: serverNow, removed: pull }), [pull]);
  const hubNodes = useMemo(() => hubs.map((h) => (laid.hubs.has(h.id) ? <Hub key={h.id} object={h} state={hubState.get(h.id)!.urgent} noticed={hubState.get(h.id)!.noticed} found={next.marked.has(h.id) && selected !== h.id} picked={selected === h.id} onZoom={onZoom} /> : null)), [objects, laid, markedSig, selected]);
  return (
    // the app's own swipe (sidebar in and out) does not reach the map
    <Marks.Provider value={markOf}>
    <Stage.Provider value={stage.current}>
    <SayContext.Provider value={sayHere.current}>
    <PanelOpen.Provider value={!!panel}>
    <CardContext.Provider value={cardEnv}>
    <div className={`cm-root${focus || selected ? " focusing" : ""}`} role="region" aria-label="Map" onScroll={(e) => { if (e.target === e.currentTarget) e.currentTarget.scrollTop = e.currentTarget.scrollLeft = 0; }} onTouchStart={(e) => e.stopPropagation()}>
      <div ref={stageRef} className="cm-stage" onScroll={(e) => { if (e.target === e.currentTarget) e.currentTarget.scrollTop = e.currentTarget.scrollLeft = 0; }} onPointerOver={hover} onPointerLeave={hover} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd} onClick={onClick}>
        <canvas ref={canvasRef} className="cm-fx" aria-hidden />
        <WireNames tags={tags.current} />{/* with the wires, under all that stands on them */}
        <div ref={worldRef} className="cm-world">
          {itemNodes}
          {hubNodes}
        </div>
      </div>
      {here && byId.get(here) && (
        <div ref={title} data-hub={here} className={`cm-title here ${hubState.get(here)?.urgent ?? "off"}`} style={tint(here, byId.get(here)?.color) as React.CSSProperties} {...(["waiting", "ready"].includes(hubState.get(here)?.urgent ?? "") ? { role: "button", tabIndex: 0, onClick: () => { goAsking(here); }, onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Enter") goAsking(here); } } : {})}>
          <ProjectMark image={byId.get(here)!.image} />
          <span>{byId.get(here)!.label}</span>
        </div>
      )}
      {note && <Card note={note} size={size} />}
      <button className="icon-btn cm-menu" onClick={onMenu} aria-label="Menu">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
      </button>
      {error ? <div className="cm-state err">Map failed: {error}</div> : data && !live?.objects.some((o) => o.open && !o.card) && <div className="cm-state">No chats</div>}
      <div className="cm-layers">
        <button type="button" className="cm-fit" aria-label="Fit" title="Fit" onClick={tidy}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
        {LAYERS.map((l) => <button key={l.id} type="button" className={hidden.has(l.id) ? "" : "on"} aria-pressed={!hidden.has(l.id)} onClick={() => toggle(l.id)}>{l.label}</button>)}
      </div>
      {composing && <Composer key={composing.id} circle={kindOf(composing.kind).compose!(composing.id)} name={composing.label} now={serverNow()} start={onStart} onStarted={(id) => { setComposer(null); wanted.current = { id, n: 0, stay: true }; setWent((n) => n + 1); pull(); }} onClose={() => setComposer(null)} onExpand={(files) => { setComposer(null); onCompose(kindOf(composing.kind).compose!(composing.id), composing.label, files); }} />}
    </div>
    </CardContext.Provider>
    </PanelOpen.Provider>
    </SayContext.Provider>
    </Stage.Provider>
    </Marks.Provider>
  );
}

// #region rendered only for what it shows
// The page round the map renders for its own reasons (a poll, a keystroke, a streaming chat): the map renders
// only when a value it draws from is another one. What it calls is handed through to the newest.
type Calls = Pick<Props, "onMenu" | "onStart" | "onPanel" | "onRead" | "onView" | "unread" | "say" | "onFocus" | "onCompose" | "onJump">;
export function calling(now: () => Calls): Calls {
  return {
    onMenu: () => now().onMenu(), onStart: (...a) => now().onStart(...a), onPanel: (...a) => now().onPanel(...a), onRead: (a) => now().onRead(a),
    onView: (...a) => now().onView(...a), unread: (...a) => now().unread(...a), onFocus: (...a) => now().onFocus(...a),
    onCompose: (...a) => now().onCompose(...a), onJump: (...a) => now().onJump(...a),
    say: { send: (...a) => now().say.send(...a), stop: (a) => now().say.stop(a), ask: (a) => now().say.ask(a), compose: (...a) => now().say.compose(...a) },
  };
}
const MapView = React.memo(ChatMapOverlay);
export default function ChatMap(props: Props) {
  const latest = useRef(props);
  latest.current = props;
  const [calls] = useState(() => calling(() => latest.current));
  return <MapView {...props} {...calls} />;
}
// #endregion
