// Which parts of each object are in the DOM. An object folded into its project or far off the screen has
// none: the painter (map-paint.ts) says what the view needs, and only an object whose answer changed renders.
export const BODY = 1, LABEL = 2, FRAME = 4;
// What is needed now (`build`), and what may stay if it is there already (`keep`, the wider of the two): a
// view that goes to and fro over one edge builds nothing twice.
export type Need = { build: number; keep: number };
export const levelOf = (had: number, need: Need): number => need.build | (had & need.keep);

export type Built = { get: (id: string) => number; set: (id: string, level: number) => void; watch: (id: string, changed: () => void) => () => void };
export function createBuilt(): Built {
  const levels = new Map<string, number>(), watched = new Map<string, () => void>();
  return {
    get: (id) => levels.get(id) ?? 0,
    set(id, level) {
      if ((levels.get(id) ?? 0) === level) return;
      levels.set(id, level);
      watched.get(id)?.();
    },
    watch(id, changed) {
      watched.set(id, changed);
      return () => { if (watched.get(id) === changed) watched.delete(id); };
    },
  };
}
