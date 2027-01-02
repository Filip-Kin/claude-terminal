// Names on screen that would run into one another. Each gives way, by how far it is covered, to what is
// there first: the projects, the windows and the badges, then the names before it, then the small lines
// under the names. Nothing here has a threshold, so a name
// comes and goes as the zoom moves them apart; its node stays either way.
import { smooth } from "./map-zoom";

// On a narrow screen only a project whose mark is this wide (px, from far out) is named there, or one that
// asks or works. Zoomed in past the far view, all are.
export const NAMED_PX = 14;
export const farNamed = (markPx: number, asks: boolean, ke: number): number => (asks || markPx >= NAMED_PX ? 1 : smooth(0.09, 0.14, ke));

export type Box = { x0: number; y0: number; x1: number; y1: number; alpha: number; of?: string; round?: boolean; alt?: Box; moved?: boolean; to?: Box; el?: HTMLElement /* the name it is the room of */ }; // on screen, px; of: whose, which it does not give way to. round: the circle in the box. alt: the next place to try. to: the one taken, where not the first
const CLEAR = 3, COVERED = 4; // a gap this wide is free; this deep into one another, hidden
// how deep a name reaches into a circle
const into = (n: Box, b: Box): number => {
  const x = (b.x0 + b.x1) / 2, y = (b.y0 + b.y1) / 2;
  return (b.x1 - b.x0) / 2 - Math.hypot(Math.max(n.x0 - x, 0, x - n.x1), Math.max(n.y0 - y, 0, y - n.y1));
};
// `fixed` never give way. The answer: for each of `names`, in their order, the share of it to show.
// A name that stands in its second place, as one with that place first: it is left only when that is taken.
export const fromSecond = (box: Box): Box => ({ ...box.alt!, alt: { ...box, alt: undefined } });
// `soft`: what a name keeps off where it can. One with no place off it is shown all the same, clear of the rest.
export function clearOf(names: Box[], fixed: readonly Box[], soft: readonly Box[] = []): number[] {
  const there = [...fixed];
  const free = (n: Box, also: readonly Box[]): number => {
    let share = 1;
    for (const b of [...there, ...also]) {
      const depth = b.round ? into(n, b) : Math.min(Math.min(n.x1, b.x1) - Math.max(n.x0, b.x0), Math.min(n.y1, b.y1) - Math.max(n.y0, b.y0));
      // half shown is shown enough to be in the way: text through text is not read at any strength
      if (depth > -CLEAR && (n.of === undefined || n.of !== b.of)) share *= 1 - smooth(-CLEAR, COVERED, depth) * Math.min(1, 2 * b.alpha);
      if (share < 0.01) return 0;
    }
    return share;
  };
  return names.map((n) => {
    // a name with a second place (`alt`) goes there where the first is covered and that one is not
    const first = (also: readonly Box[]): { share: number; at: Box } => {
      let best = { share: free(n, also), at: n };
      for (let c = n.alt; c && best.share < 0.85; c = c.alt) { const other = free(c, also); if (other > best.share) best = { share: other, at: c }; }
      return best;
    };
    let { share, at } = first(soft);
    if (soft.length && share < 0.85) ({ share, at } = first([]));
    n.moved = at !== n; n.to = at === n ? undefined : at;
    if (share) there.push({ ...at, alpha: at.alpha * share });
    return share;
  });
}
// The room a name takes: a line of `chars` letters of a `font` px face, `lines` high, in world px.
export const nameSize = (chars: number, font: number, lines = 1): { w: number; h: number } => ({ w: Math.min(180, chars * font * 0.55 + 8), h: lines * font * 1.35 });
// A process's line, "folder · CPU 5%", with a long path cut to its tail; its card has all of it.
const PATH_MOST = 24;
export function tailSub(sub: string): string {
  const [path, ...rest] = sub.split(" · ");
  if (!rest.length || !path.includes("/")) return sub;
  const parts = path.split("/").filter(Boolean);
  let tail = parts.slice(-2).join("/");
  if (tail.length > PATH_MOST) tail = parts[parts.length - 1];
  if (tail.length > PATH_MOST) tail = `${tail.slice(0, 10)}…${tail.slice(1 - PATH_MOST + 10)}`;
  return [tail, ...rest].join(" · ");
}
