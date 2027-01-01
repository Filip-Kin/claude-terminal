// Names on screen that would run into one another. Each gives way, by how far it is covered, to what is
// there first: the projects, the windows and the badges, then the names before it, then the small lines
// under the names. Nothing here has a threshold, so a name
// comes and goes as the zoom moves them apart; its node stays either way.
import { smooth } from "./map-zoom";

export type Box = { x0: number; y0: number; x1: number; y1: number; alpha: number; of?: string }; // on screen, px; of: whose, which it does not give way to
const CLEAR = 3, COVERED = 4; // a gap this wide is free; this deep into one another, hidden
// `fixed` never give way. The answer: for each of `names`, in their order, the share of it to show.
export function clearOf(names: readonly Box[], fixed: readonly Box[]): number[] {
  const there = [...fixed];
  return names.map((n) => {
    let share = 1;
    for (const b of there) {
      const depth = Math.min(Math.min(n.x1, b.x1) - Math.max(n.x0, b.x0), Math.min(n.y1, b.y1) - Math.max(n.y0, b.y0));
      // half shown is shown enough to be in the way: text through text is not read at any strength
      if (depth > -CLEAR && (n.of === undefined || n.of !== b.of)) share *= 1 - smooth(-CLEAR, COVERED, depth) * Math.min(1, 2 * b.alpha);
      if (share < 0.01) return 0;
    }
    there.push({ ...n, alpha: n.alpha * share });
    return share;
  });
}
// The room a name takes: a line of `chars` letters of a `font` px face, `lines` high, in world px.
export const nameSize = (chars: number, font: number, lines = 1): { w: number; h: number } => ({ w: Math.min(180, chars * font * 0.55 + 8), h: lines * font * 1.35 });
