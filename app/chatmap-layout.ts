// The chat map's geometry (app/chatmap.tsx): the tree, the view (pan and zoom) and the message lines.
export type MapNode = { id: string; name: string; title: string; model: string; provider: string; open: boolean; busy: boolean; waiting: boolean; parent: string | null; typed: boolean };
export type MapEdge = { ts: number; from: string; to: string; kind: "message" | "spawn"; chars: number };
export type MapData = { nodes: MapNode[]; edges: MapEdge[]; now: number };
export type Point = { x: number; y: number };
export type View = { x: number; y: number; k: number }; // x, y: the scene point at the top left of the screen
export type Size = { w: number; h: number };

export const NODE_W = 150, NODE_H = 44, GAP_X = 24, GAP_Y = 70;
export const K_MIN = 0.25, K_MAX = 3;

// #region tree
type Unit = { w: number; h: number; anchor: number; put: (left: number, y: number) => void }; // anchor: where the parent's line ends, from `left`

// Top left corner of every node. A layered tree: roots side by side at the top, children centred under their
// parent. `perRow` is how many boxes wide a group of siblings may get: childless ones past that stack in a
// block, and subtrees go on further shelves below. Infinity: every sibling in one row.
export function layoutTree(nodes: Pick<MapNode, "id" | "parent">[], perRow = Infinity): Map<string, Point> {
  const ids = new Set(nodes.map((n) => n.id)), kids = new Map<string, string[]>(), roots: string[] = [];
  for (const n of nodes) {
    if (n.parent && n.parent !== n.id && ids.has(n.parent)) kids.set(n.parent, [...(kids.get(n.parent) ?? []), n.id]);
    else roots.push(n.id);
  }
  const out = new Map<string, Point>(), seen = new Set<string>();
  const widest = perRow * (NODE_W + GAP_X) - GAP_X;

  const subtree = (id: string): Unit => {
    seen.add(id);
    const below = row((kids.get(id) ?? []).filter((c) => !seen.has(c)));
    const w = Math.max(NODE_W, below.w), shift = (w - below.w) / 2;
    const anchor = below.w ? shift + below.anchor : w / 2;
    return { w, h: NODE_H + (below.h ? GAP_Y + below.h : 0), anchor, put: (left, y) => { out.set(id, { x: left + anchor - NODE_W / 2, y }); below.put(left + shift, y + NODE_H + GAP_Y); } };
  };
  const block = (leaves: string[]): Unit => {
    for (const id of leaves) seen.add(id);
    const cols = Math.min(perRow, leaves.length), w = cols * (NODE_W + GAP_X) - GAP_X;
    return { w, h: Math.ceil(leaves.length / cols) * (NODE_H + GAP_X) - GAP_X, anchor: w / 2, put: (left, y) => leaves.forEach((id, i) => {
      const r = Math.floor(i / cols), inRow = Math.min(cols, leaves.length - r * cols);
      out.set(id, { x: left + (w - (inRow * (NODE_W + GAP_X) - GAP_X)) / 2 + (i % cols) * (NODE_W + GAP_X), y: y + r * (NODE_H + GAP_X) });
    }) };
  };
  function row(siblings: string[]): Unit {
    const leaves = siblings.filter((id) => !kids.has(id));
    const units = leaves.length > perRow ? [...siblings.filter((id) => kids.has(id)).map(subtree), block(leaves)] : siblings.map(subtree);
    const shelves: { units: { u: Unit; left: number }[]; w: number; h: number }[] = [];
    for (const u of units) {
      let s = shelves.at(-1);
      if (!s || s.w + GAP_X + u.w > widest) shelves.push(s = { units: [], w: -GAP_X, h: 0 });
      s.units.push({ u, left: s.w + GAP_X });
      s.w += GAP_X + u.w;
      s.h = Math.max(s.h, u.h);
    }
    const w = Math.max(0, ...shelves.map((s) => s.w));
    const h = shelves.reduce((sum, s) => sum + s.h, 0) + Math.max(0, shelves.length - 1) * GAP_Y;
    const top = shelves[0];
    const anchor = top ? (w - top.w) / 2 + (top.units[0].u.anchor + top.units.at(-1)!.left + top.units.at(-1)!.u.anchor) / 2 : 0;
    return { w, h, anchor, put: (left, y) => {
      for (const s of shelves) {
        for (const x of s.units) x.u.put(left + (w - s.w) / 2 + x.left, y);
        y += s.h + GAP_Y;
      }
    } };
  }

  row(roots).put(0, 0);
  // chats that name each other as starter have no root: the first of them becomes one
  let right = Math.max(-GAP_X, ...[...out.values()].map((p) => p.x + NODE_W));
  for (const n of nodes) {
    if (seen.has(n.id)) continue;
    const u = subtree(n.id);
    u.put(right + GAP_X, 0);
    right += GAP_X + u.w;
  }
  return out;
}

// The width of the groups that shows this tree largest on a screen of this size. A tree that fits anyway keeps its rows.
export function bestPerRow(nodes: Pick<MapNode, "id" | "parent">[], size: Size): number {
  let best = Infinity, scale = 0;
  for (const perRow of [Infinity, 12, 10, 8, 6, 5, 4, 3, 2]) {
    const k = fitScale(layoutTree(nodes, perRow).values(), size);
    if (k > scale * 1.001) { best = perRow; scale = k; }
  }
  return best;
}
// #endregion

// #region view
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
// Zoom by `factor` with the scene point under screen point (sx, sy) staying there.
export function zoomAt(v: View, sx: number, sy: number, factor: number): View {
  const k = clamp(v.k * factor, K_MIN, K_MAX);
  return { x: v.x + sx / v.k - sx / k, y: v.y + sy / v.k - sy / k, k };
}
export const PAD = { side: 16, top: 64, bottom: 64 }; // room for the close button and the counts
const bounds = (all: Point[]) => ({
  x0: Math.min(...all.map((p) => p.x)), x1: Math.max(...all.map((p) => p.x)) + NODE_W,
  y0: Math.min(...all.map((p) => p.y)), y1: Math.max(...all.map((p) => p.y)) + NODE_H,
});
// The zoom that shows every node, never larger than life.
function fitScale(points: Iterable<Point>, size: Size): number {
  const all = [...points];
  if (!all.length) return 1;
  const b = bounds(all);
  return Math.min((size.w - 2 * PAD.side) / (b.x1 - b.x0), (size.h - PAD.top - PAD.bottom) / (b.y1 - b.y0), 1);
}
// All nodes in view, as far as the smallest zoom allows.
export function fitView(points: Iterable<Point>, size: Size): View {
  const all = [...points];
  if (!all.length) return { x: 0, y: 0, k: 1 };
  const b = bounds(all), k = clamp(fitScale(all, size), K_MIN, 1);
  return { x: (b.x0 + b.x1) / 2 - size.w / 2 / k, y: (b.y0 + b.y1) / 2 - (PAD.top + (size.h - PAD.top - PAD.bottom) / 2) / k, k };
}
// #endregion

// #region message lines
export const WINDOW_MS = 60 * 60_000, FRESH_MS = 2 * 60_000;
export type Link = { key: string; a: string; b: string; back: boolean; ts: number; count: number; freshAB: boolean; freshBA: boolean };
// One line per pair of chats. `back`: the newest message went from b to a.
export function links(edges: MapEdge[], now: number): Link[] {
  const out = new Map<string, Link>();
  for (const e of edges) {
    if (e.from === e.to) continue;
    const [a, b] = e.from < e.to ? [e.from, e.to] : [e.to, e.from], key = `${a} ${b}`, back = e.from === b;
    const l = out.get(key) ?? { key, a, b, back, ts: 0, count: 0, freshAB: false, freshBA: false };
    l.count++;
    if (e.ts >= l.ts) { l.ts = e.ts; l.back = back; }
    if (now - e.ts < FRESH_MS) { if (back) l.freshBA = true; else l.freshAB = true; }
    out.set(key, l);
  }
  return [...out.values()];
}
export const ageOpacity = (age: number): number => 0.9 - 0.75 * clamp(age / WINDOW_MS, 0, 1);

// Where the line from a box's centre towards `to` leaves the box.
function border(c: Point, to: Point): Point {
  const dx = to.x - c.x, dy = to.y - c.y;
  if (!dx && !dy) return c;
  const t = Math.min(dx ? NODE_W / 2 / Math.abs(dx) : Infinity, dy ? NODE_H / 2 / Math.abs(dy) : Infinity, 1);
  return { x: c.x + dx * t, y: c.y + dy * t };
}
// A curve between two nodes (top left corners), bowed to one side so it does not cover the tree's own line.
export function messageCurve(pa: Point, pb: Point, back: boolean): { d: string; mid: Point } {
  const a = { x: pa.x + NODE_W / 2, y: pa.y + NODE_H / 2 }, b = { x: pb.x + NODE_W / 2, y: pb.y + NODE_H / 2 };
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1, bow = clamp(len * 0.15, 28, 90);
  const c = { x: (a.x + b.x) / 2 - ((b.y - a.y) / len) * bow, y: (a.y + b.y) / 2 + ((b.x - a.x) / len) * bow };
  const s = border(a, c), e = border(b, c);
  const [from, to] = back ? [e, s] : [s, e];
  return { d: `M${from.x} ${from.y}Q${c.x} ${c.y} ${to.x} ${to.y}`, mid: { x: 0.25 * s.x + 0.5 * c.x + 0.25 * e.x, y: 0.25 * s.y + 0.5 * c.y + 0.25 * e.y } };
}
// The org chart's lines from one chat to the chats it started: a trunk down, a bus halfway to the first row
// below, and a drop into every child. A child on a further row hangs from the same bus at its own x.
export function parentPath(parent: Point, children: Point[]): string {
  const x = parent.x + NODE_W / 2, bus = parent.y + NODE_H + GAP_Y / 2, xs = children.map((c) => c.x + NODE_W / 2);
  const drops = children.map((c, i) => `M${xs[i]} ${bus}V${c.y}`).join("");
  return `M${x} ${parent.y + NODE_H}V${bus}M${Math.min(x, ...xs)} ${bus}H${Math.max(x, ...xs)}${drops}`;
}
// #endregion

// #region labels
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
// The chat's name, else its title: a name made of provider and id says nothing.
export const nodeLabel = (n: Pick<MapNode, "id" | "name" | "title">): string =>
  cut(n.name && !n.name.endsWith(`-${n.id.slice(0, 8)}`) ? n.name : n.title || n.name, 19);
// #endregion
