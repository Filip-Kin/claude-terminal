// The chat map's geometry (app/chatmap.tsx): the circles, the trees in them, the view (pan and zoom, and
// what each zoom level shows) and the message lines.
export type MapTail = { lines: string[]; phase: string; detail: string };
export type MapNode = { id: string; name: string; title: string; model: string; provider: string; open: boolean; busy: boolean; waiting: boolean; parent: string | null; typed: boolean; circle: string; past?: boolean; mtime?: number; tail?: MapTail };
export type MapNote = { file: string; name: string; description: string };
export type MapCircle = { id: string; name: string; root: string; notes: MapNote[] };
export type MapEdge = { ts: number; from: string; to: string; kind: "message" | "spawn"; chars: number };
export type MapData = { circles: MapCircle[]; nodes: MapNode[]; edges: MapEdge[]; now: number };
export type Point = { x: number; y: number };
export type View = { x: number; y: number; k: number }; // x, y: the scene point at the top left of the screen
export type Size = { w: number; h: number };
export type Rect = Point & Size; // x, y: the top left corner
export type Box = { w: number; h: number; gx: number; gy: number };

export const NODE_W = 150, NODE_H = 44, GAP_X = 24, GAP_Y = 70;
const NODE: Box = { w: NODE_W, h: NODE_H, gx: GAP_X, gy: GAP_Y };
// The boxes on the map. A card's slot is the size of the near level's window; the mid level draws its top.
export const CARD_W = 220, CARD_H = 160, MID_H = 72, CHIP_W = 170, CHIP_H = 26;
const CARD: Box = { w: CARD_W, h: CARD_H, gx: 24, gy: 56 };
export const K_MIN = 0.02, K_MAX = 3;

// #region tree
type Unit = { w: number; h: number; anchor: number; put: (left: number, y: number) => void }; // anchor: where the parent's line ends, from `left`

// Top left corner of every node. A layered tree: roots side by side at the top, children centred under their
// parent. `perRow` is how many boxes wide a group of siblings may get: childless ones past that stack in a
// block, and subtrees go on shelves below it, so what folds away at the mid level lies at the bottom. Infinity: every sibling in one row.
export function layoutTree(nodes: Pick<MapNode, "id" | "parent">[], perRow = Infinity, box: Box = NODE): Map<string, Point> {
  const { w: BW, h: BH, gx: GX, gy: GY } = box;
  const ids = new Set(nodes.map((n) => n.id)), kids = new Map<string, string[]>(), roots: string[] = [];
  for (const n of nodes) {
    if (n.parent && n.parent !== n.id && ids.has(n.parent)) kids.set(n.parent, [...(kids.get(n.parent) ?? []), n.id]);
    else roots.push(n.id);
  }
  const out = new Map<string, Point>(), seen = new Set<string>();
  const widest = perRow * (BW + GX) - GX;

  const subtree = (id: string): Unit => {
    seen.add(id);
    const below = row((kids.get(id) ?? []).filter((c) => !seen.has(c)));
    const w = Math.max(BW, below.w), shift = (w - below.w) / 2;
    const anchor = below.w ? shift + below.anchor : w / 2;
    return { w, h: BH + (below.h ? GY + below.h : 0), anchor, put: (left, y) => { out.set(id, { x: left + anchor - BW / 2, y }); below.put(left + shift, y + BH + GY); } };
  };
  const block = (leaves: string[]): Unit => {
    for (const id of leaves) seen.add(id);
    const cols = Math.min(perRow, leaves.length), w = cols * (BW + GX) - GX;
    return { w, h: Math.ceil(leaves.length / cols) * (BH + GX) - GX, anchor: w / 2, put: (left, y) => leaves.forEach((id, i) => {
      const r = Math.floor(i / cols), inRow = Math.min(cols, leaves.length - r * cols);
      out.set(id, { x: left + (w - (inRow * (BW + GX) - GX)) / 2 + (i % cols) * (BW + GX), y: y + r * (BH + GX) });
    }) };
  };
  function row(siblings: string[]): Unit {
    const leaves = siblings.filter((id) => !kids.has(id));
    const units = leaves.length > perRow ? [block(leaves), ...siblings.filter((id) => kids.has(id)).map(subtree)] : siblings.map(subtree);
    const shelves: { units: { u: Unit; left: number }[]; w: number; h: number }[] = [];
    for (const u of units) {
      let s = shelves.at(-1);
      if (!s || s.w + GX + u.w > widest) shelves.push(s = { units: [], w: -GX, h: 0 });
      s.units.push({ u, left: s.w + GX });
      s.w += GX + u.w;
      s.h = Math.max(s.h, u.h);
    }
    const w = Math.max(0, ...shelves.map((s) => s.w));
    const h = shelves.reduce((sum, s) => sum + s.h, 0) + Math.max(0, shelves.length - 1) * GY;
    const top = shelves[0];
    const anchor = top ? (w - top.w) / 2 + (top.units[0].u.anchor + top.units.at(-1)!.left + top.units.at(-1)!.u.anchor) / 2 : 0;
    return { w, h, anchor, put: (left, y) => {
      for (const s of shelves) {
        for (const x of s.units) x.u.put(left + (w - s.w) / 2 + x.left, y);
        y += s.h + GY;
      }
    } };
  }

  row(roots).put(0, 0);
  // chats that name each other as starter have no root: the first of them becomes one
  let right = Math.max(-GX, ...[...out.values()].map((p) => p.x + BW));
  for (const n of nodes) {
    if (seen.has(n.id)) continue;
    const u = subtree(n.id);
    u.put(right + GX, 0);
    right += GX + u.w;
  }
  return out;
}

// The width of the groups that shows this tree largest on a screen of this shape. A tree that fits anyway keeps its rows.
export function bestPerRow(nodes: Pick<MapNode, "id" | "parent">[], size: Size, box: Box = NODE): number {
  let best = Infinity, scale = 0;
  for (const perRow of [Infinity, 12, 10, 8, 6, 5, 4, 3, 2]) {
    const all = [...layoutTree(nodes, perRow, box).values()];
    if (!all.length) break;
    const b = boundsOf(all.map((p) => ({ ...p, w: box.w, h: box.h })));
    const k = Math.min(size.w / b.w, size.h / b.h, 1);
    if (k > scale * 1.001) { best = perRow; scale = k; }
  }
  return best;
}
// #endregion

// #region circles
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
export function boundsOf(rects: Rect[]): Rect {
  if (!rects.length) return { x: 0, y: 0, w: 0, h: 0 };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const r of rects) { x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h); }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
const hits = (a: Rect, b: Rect, gap: number) => a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;

export const R_MIN = 360, R_STEP = 80; // no disc too small to tap; radii in steps, so a chip more or less moves nothing
const RIM = 48;
// One circle, its centre at 0,0: the live chats as a tree in the middle, the chips on rings around it,
// each at the first free place going outwards from the top. Positions are top left corners.
export function layoutCircle(live: Pick<MapNode, "id" | "parent">[], chips: string[], size: Size): { r: number; nodes: Map<string, Point>; chips: Map<string, Point> } {
  const tree = layoutTree(live, bestPerRow(live, size, CARD), CARD);
  const at = boundsOf([...tree.values()].map((p) => ({ ...p, w: CARD_W, h: CARD_H })));
  const nodes = new Map([...tree].map(([id, p]) => [id, { x: p.x - at.x - at.w / 2, y: p.y - at.y - at.h / 2 }]));
  const taken: Rect[] = tree.size ? [{ x: -at.w / 2, y: -at.h / 2, w: at.w, h: at.h }] : [];
  const placed = new Map<string, Point>();
  let next = 0;
  for (let ring = 0; next < chips.length; ring += 17) {
    const steps = ring ? Math.ceil((2 * Math.PI * ring) / 24) : 1;
    for (let i = 0; i < steps && next < chips.length; i++) {
      // out from the top, to one side and the other in turn
      const turn = ((i % 2 ? 1 : -1) * Math.ceil(i / 2) * 2 * Math.PI) / steps - Math.PI / 2;
      const rect = { x: Math.round(Math.cos(turn) * ring - CHIP_W / 2), y: Math.round(Math.sin(turn) * ring - CHIP_H / 2), w: CHIP_W, h: CHIP_H };
      if (taken.some((t) => hits(rect, t, 8))) continue;
      taken.push(rect);
      placed.set(chips[next++], { x: rect.x, y: rect.y });
    }
  }
  const far = Math.max(0, ...taken.map((t) => Math.hypot(Math.max(Math.abs(t.x), Math.abs(t.x + t.w)), Math.max(Math.abs(t.y), Math.abs(t.y + t.h)))));
  return { r: Math.max(R_MIN, Math.ceil((far + RIM) / R_STEP) * R_STEP), nodes, chips: placed };
}

export const PACK_GAP = 70;
// Circles on the plane without overlap, the busy ones first and so nearest the centre, then by size. The
// cluster takes the screen's shape (aspect = width / height). The same input gives the same places.
export function packCircles(items: { id: string; r: number; hot: number }[], aspect: number): Map<string, Point> {
  const a = clamp(aspect, 0.4, 2.5), out = new Map<string, Point>(), placed: { x: number; y: number; r: number }[] = [];
  for (const c of [...items].sort((p, q) => q.hot - p.hot || q.r - p.r || p.id.localeCompare(q.id))) {
    const free = (x: number, y: number) => placed.every((p) => Math.hypot(p.x - x, p.y - y) >= p.r + c.r + PACK_GAP);
    let spot: Point | null = free(0, 0) ? { x: 0, y: 0 } : null;
    for (let d = 60; !spot; d += 60) { // ellipses of the screen's shape, outwards
      const rx = d * Math.sqrt(a), ry = d / Math.sqrt(a), steps = Math.ceil((2 * Math.PI * Math.max(rx, ry)) / 90);
      for (let i = 0; i < steps && !spot; i++) {
        const t = (2 * Math.PI * i) / steps + Math.PI, x = rx * Math.cos(t), y = ry * Math.sin(t);
        if (free(x, y)) spot = { x, y };
      }
    }
    placed.push({ ...spot, r: c.r });
    out.set(c.id, spot);
  }
  return out;
}

export type Disc = Point & { r: number }; // x, y: the centre
export type MapLayout = { circles: Map<string, Disc>; nodes: Map<string, Point>; chips: Map<string, Point> };
export const noteKey = (file: string): string => "n:" + file;
export const chipKey = (id: string): string => "p:" + id;
// The whole map: live chats (and the recent talkers) as trees inside their circle, past chats and notes as
// chips around them. `hot`: 2 busy, 1 open, else 0, taken when the map opened so that nothing jumps later.
export function layoutMap(circles: Pick<MapCircle, "id" | "notes">[], nodes: Pick<MapNode, "id" | "parent" | "circle" | "past">[], hot: ReadonlyMap<string, number>, size: Size): MapLayout {
  const parts = circles.map((c) => {
    const mine = nodes.filter((n) => n.circle === c.id);
    const chips = [...mine.filter((n) => n.past).map((n) => chipKey(n.id)), ...c.notes.map((n) => noteKey(n.file))];
    return { id: c.id, ...layoutCircle(mine.filter((n) => !n.past), chips, size) };
  });
  const at = packCircles(parts.map((p) => ({ id: p.id, r: p.r, hot: hot.get(p.id) ?? 0 })), size.w / Math.max(1, size.h));
  const out: MapLayout = { circles: new Map(), nodes: new Map(), chips: new Map() };
  for (const p of parts) {
    const c = at.get(p.id)!;
    out.circles.set(p.id, { x: c.x, y: c.y, r: p.r });
    for (const [id, q] of p.nodes) out.nodes.set(id, { x: c.x + q.x, y: c.y + q.y });
    for (const [key, q] of p.chips) out.chips.set(key, { x: c.x + q.x, y: c.y + q.y });
  }
  return out;
}
export const discRect = (c: Disc): Rect => ({ x: c.x - c.r, y: c.y - c.r, w: 2 * c.r, h: 2 * c.r });
// #endregion

// #region levels
export type Level = "far" | "mid" | "near";
export const K_MID = 0.3, K_NEAR = 0.75, K_HYST = 0.05;
// A level is left downwards only K_HYST under the zoom that entered it, so a pinch at the edge does not flicker.
export function levelFor(k: number, prev: Level | null): Level {
  if (k >= K_NEAR - (prev === "near" ? K_HYST : 0)) return "near";
  return k >= K_MID - (prev === "mid" || prev === "near" ? K_HYST : 0) ? "mid" : "far";
}

// "waiting": it needs an answer. "ready": a chat a person wrote in has finished and nobody has read it.
export type Status = "waiting" | "ready" | "busy" | "idle" | "closed";
const URGENCY: Status[] = ["waiting", "ready", "busy", "idle", "closed"];
export function statusOf(n: Pick<MapNode, "id" | "open" | "busy" | "waiting" | "typed" | "mtime">, unread: (id: string, mtime: number) => boolean = () => false): Status {
  if (n.waiting) return "waiting";
  if (n.busy) return "busy";
  if (n.typed && n.mtime != null && unread(n.id, n.mtime)) return "ready";
  return n.open ? "idle" : "closed";
}
// The chat a circle's ring comes from: one that waits, else the newest finished one.
export function causeOf<T extends { status: Status; mtime?: number }>(chats: T[]): T | null {
  const of = (s: Status) => chats.filter((c) => c.status === s).sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0))[0];
  return of("waiting") ?? of("ready") ?? null;
}
export const mostUrgent = (all: Status[]): Status => URGENCY.find((s) => all.includes(s)) ?? "closed";

// At the mid level a worker tree deeper than one folds: chat -> the card that stands for it (itself when
// shown). Parents outside the list count as none.
export function foldTree(nodes: Pick<MapNode, "id" | "parent">[]): Map<string, string> {
  const parent = new Map(nodes.map((n) => [n.id, n.parent]));
  return new Map(nodes.map((n) => {
    const chain = [n.id];
    for (let p = n.parent; p && parent.has(p) && !chain.includes(p); p = parent.get(p)) chain.push(p);
    return [n.id, chain.length > 2 ? chain[chain.length - 2] : n.id];
  }));
}

export type TailLine = { key: number; text: string };
// The window's lines with stable keys, so that only a line that is new slides in. The new list is the old
// one moved up by some lines; its newest line may still be growing.
export function carryKeys(prev: TailLine[], next: string[]): TailLine[] {
  let shift = prev.length, best = 0;
  for (let s = 0; s < prev.length; s++) {
    let same = 0;
    for (let i = 0; i < next.length && s + i < prev.length; i++) if (prev[s + i].text === next[i]) same++;
    if (same > best) { best = same; shift = s; }
  }
  if (!best && prev.length === 1 && next.length === 1) shift = 0; // one line, growing
  let key = prev.length ? prev[prev.length - 1].key : 0;
  return next.map((text, i) => ({ text, key: prev[shift + i]?.key ?? ++key }));
}
// #endregion

// #region view
// Zoom by `factor` with the scene point under screen point (sx, sy) staying there.
export function zoomAt(v: View, sx: number, sy: number, factor: number): View {
  const k = clamp(v.k * factor, K_MIN, K_MAX);
  return { x: v.x + sx / v.k - sx / k, y: v.y + sy / v.k - sy / k, k };
}
export const PAD = { side: 8, top: 56, bottom: 48 }; // room for the close button and the counts
// The view that centres a rectangle, as large as fits between `min` and `max` zoom.
export function fitRect(r: Rect, size: Size, min = K_MIN, max = 1): View {
  const tall = size.h - PAD.top - PAD.bottom;
  const k = clamp(Math.min((size.w - 2 * PAD.side) / (r.w || 1), tall / (r.h || 1)), Math.max(min, K_MIN), Math.min(max, K_MAX));
  return { x: r.x + r.w / 2 - size.w / 2 / k, y: r.y + r.h / 2 - (PAD.top + tall / 2) / k, k };
}
// Part of the way from one view to another: the zoom evenly by ratio, the screen's centre evenly by distance.
export function between(a: View, b: View, t: number, size: Size): View {
  if (t >= 1) return b;
  const k = a.k * Math.pow(b.k / a.k, t), mid = (v: View) => ({ x: v.x + size.w / 2 / v.k, y: v.y + size.h / 2 / v.k });
  const p = mid(a), q = mid(b);
  return { x: p.x + (q.x - p.x) * t - size.w / 2 / k, y: p.y + (q.y - p.y) * t - size.h / 2 / k, k };
}
// #endregion

// #region message lines
export const WINDOW_MS = 60 * 60_000;
export type Link = { key: string; a: string; b: string; back: boolean; ts: number; count: number };
// One line per pair of chats. `back`: the newest message went from b to a.
export function links(edges: MapEdge[]): Link[] {
  const out = new Map<string, Link>();
  for (const e of edges) {
    if (e.from === e.to) continue;
    const [a, b] = e.from < e.to ? [e.from, e.to] : [e.to, e.from], key = `${a} ${b}`, back = e.from === b;
    const l = out.get(key) ?? { key, a, b, back, ts: 0, count: 0 };
    l.count++;
    if (e.ts >= l.ts) { l.ts = e.ts; l.back = back; }
    out.set(key, l);
  }
  return [...out.values()];
}
// The messages that came in since the last answer: those newer than the newest one seen. `seen` null is
// the first answer, whose messages are history and do not pulse.
export function newEdges(edges: MapEdge[], seen: number | null, now: number): { fresh: MapEdge[]; seen: number } {
  return { fresh: seen === null ? [] : edges.filter((e) => e.ts > seen), seen: Math.max(seen ?? now, ...edges.map((e) => e.ts)) };
}
export const ageOpacity = (age: number): number => 0.55 - 0.4 * clamp(age / WINDOW_MS, 0, 1);

// Where the line from a box's centre towards `to` leaves the box.
function border(c: Point, to: Point, box: Size): Point {
  const dx = to.x - c.x, dy = to.y - c.y;
  if (!dx && !dy) return c;
  const t = Math.min(dx ? box.w / 2 / Math.abs(dx) : Infinity, dy ? box.h / 2 / Math.abs(dy) : Infinity, 1);
  return { x: c.x + dx * t, y: c.y + dy * t };
}
// A curve between two centres, bowed to one side so it does not cover the tree's own line. `edge` cuts it
// at the shape it starts or ends in.
function curve(a: Point, b: Point, back: boolean, edgeA: (to: Point) => Point, edgeB: (to: Point) => Point, bow?: number): { d: string; mid: Point } {
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  bow ??= clamp(len * 0.15, 28, 240);
  const c = { x: (a.x + b.x) / 2 - ((b.y - a.y) / len) * bow, y: (a.y + b.y) / 2 + ((b.x - a.x) / len) * bow };
  const s = edgeA(c), e = edgeB(c);
  const [from, to] = back ? [e, s] : [s, e];
  return { d: `M${from.x} ${from.y}Q${c.x} ${c.y} ${to.x} ${to.y}`, mid: { x: 0.25 * s.x + 0.5 * c.x + 0.25 * e.x, y: 0.25 * s.y + 0.5 * c.y + 0.25 * e.y } };
}
// Between two cards (top left corners).
export function messageCurve(pa: Point, pb: Point, back: boolean, box: Size = { w: NODE_W, h: NODE_H }): { d: string; mid: Point } {
  const a = { x: pa.x + box.w / 2, y: pa.y + box.h / 2 }, b = { x: pb.x + box.w / 2, y: pb.y + box.h / 2 };
  return curve(a, b, back, (to) => border(a, to, box), (to) => border(b, to, box));
}
// Between two circles, rim to rim.
export function discCurve(a: Disc, b: Disc, back: boolean): { d: string; mid: Point } {
  const rim = (c: Disc) => (to: Point): Point => { const len = Math.hypot(to.x - c.x, to.y - c.y) || 1; return { x: c.x + ((to.x - c.x) / len) * c.r, y: c.y + ((to.y - c.y) / len) * c.r }; };
  // bowed by the open space between the rims: a bow from the centres' distance loops back between near circles
  return curve(a, b, back, rim(a), rim(b), clamp((Math.hypot(b.x - a.x, b.y - a.y) - a.r - b.r) * 0.2, 0, 160));
}
// The org chart's lines from one chat to the chats it started: a trunk down, a bus halfway to the first row
// below, and a drop into every child. A child on a further row hangs from the same bus at its own x.
export function parentPath(parent: Point, children: Point[], box: Pick<Box, "w" | "h" | "gy"> = NODE): string {
  const x = parent.x + box.w / 2, bus = parent.y + box.h + box.gy / 2, xs = children.map((c) => c.x + box.w / 2);
  const drops = children.map((c, i) => `M${xs[i]} ${bus}V${c.y}`).join("");
  return `M${x} ${parent.y + box.h}V${bus}M${Math.min(x, ...xs)} ${bus}H${Math.max(x, ...xs)}${drops}`;
}
// #endregion

// The lines from one chat to the chats it started: an org chart while they stand in one row; a block of
// several rows gets one line to an outline around it, so that no line runs through a card.
export function familyPath(parent: Point, children: Point[], box: Pick<Box, "w" | "h" | "gy">): string {
  if (new Set(children.map((c) => c.y)).size < 2) return parentPath(parent, children, box);
  const all = boundsOf(children.map((c) => ({ ...c, w: box.w, h: box.h }))), pad = 10, x = parent.x + box.w / 2;
  const top = all.y - pad, left = all.x - pad, right = all.x + all.w + pad, bottom = all.y + all.h + pad;
  return `M${x} ${parent.y + box.h}V${top}M${Math.min(x, left)} ${top}H${Math.max(x, right)}M${left} ${top}V${bottom}H${right}V${top}`;
}

// #region labels
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
// The chat's name, else its title: a name made of provider and id says nothing.
export const chatLabel = (n: Pick<MapNode, "id" | "name" | "title">): string =>
  n.name && !n.name.endsWith(`-${n.id.slice(0, 8)}`) ? n.name : n.title || n.name;
export const nodeLabel = (n: Pick<MapNode, "id" | "name" | "title">): string => cut(chatLabel(n), 19);
// #endregion
