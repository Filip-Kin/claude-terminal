// What changes with the data and not with the zoom (a chat turning busy, a weight, a role) goes there in
// EASE_MS from wherever it is, never in one frame.
export const EASE_MS = 300;
type Tween = { from: number; to: number; began: number };
export type Ease = {
  to: (key: string, to: number, now: number, first?: number) => number; // `first`: where a key not seen before starts from
  toward: (key: string, to: number, now: number) => number; // follows a target that moves with the zoom; a jump in it takes EASE_MS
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
    toward(key, to, now) {
      let t = all.get(key);
      if (!t) all.set(key, (t = { from: to, to, began: now }));
      // `from` is where it stands, `began` when it was last asked; a long rest counts as one frame
      const step = Math.min(34, Math.max(0, now - t.began)) / EASE_MS;
      t.from += Math.max(-step, Math.min(step, to - t.from));
      t.to = to; t.began = now;
      if (t.from !== to) moving = true;
      return t.from;
    },
    turn() { const was = moving; moving = false; return was; },
    keep(has) { for (const key of all.keys()) if (!has(key)) all.delete(key); },
  };
}

// What there is to draw of one sort (wires, halos, lights), by key: a new one comes up and one that is no
// longer there goes out over EASE_MS. `there` holds what still exists, drawn this time or not.
export type Trail<T> = (now: number, drawn: ReadonlyMap<string, T>, there: ReadonlySet<string>) => { value: T; share: number }[];
export function createTrail<T>(ease: Ease, sort: string): Trail<T> {
  let last = new Map<string, T>(), began = false;
  return (now, drawn, there) => {
    const out: { value: T; share: number }[] = [], next = new Map<string, T>();
    for (const [key, value] of drawn) { next.set(key, value); out.push({ value, share: ease.to(`${sort}\n${key}`, 1, now, began ? 0 : 1) }); }
    for (const [key, value] of last) {
      if (drawn.has(key) || there.has(key)) continue;
      const share = ease.to(`${sort}\n${key}`, 0, now);
      if (share > 0) { next.set(key, value); out.push({ value, share }); }
    }
    began ||= drawn.size > 0;
    last = next;
    return out;
  };
}
