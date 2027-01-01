// What changes with the data and not with the zoom (a chat turning busy, a weight, a role) goes there in
// EASE_MS from wherever it is, never in one frame.
export const EASE_MS = 300;
type Tween = { from: number; to: number; began: number };
export type Ease = {
  to: (key: string, to: number, now: number, first?: number) => number; // `first`: where a key not seen before starts from
  turn: () => boolean;                   // ends a frame: whether anything is still on its way
  keep: (has: (key: string) => boolean) => void;
};
const along = (t: Tween, now: number): number => { const u = Math.min(1, Math.max(0, (now - t.began) / EASE_MS)); return u >= 1 ? t.to : t.from + (t.to - t.from) * u * u * (3 - 2 * u); };
export function createEase(): Ease {
  const all = new Map<string, Tween>();
  let moving = false;
  return {
    to(key, to, now, first = to) {
      let t = all.get(key);
      if (!t) all.set(key, (t = { from: first, to, began: now }));
      else if (t.to !== to) { t.from = along(t, now); t.to = to; t.began = now; }
      const v = along(t, now);
      if (v !== t.to) moving = true;
      return v;
    },
    turn() { const was = moving; moving = false; return was; },
    keep(has) { for (const key of all.keys()) if (!has(key)) all.delete(key); },
  };
}
