// When the map's loops run. Nothing moves, nothing is asked for: no frame is scheduled. Also when the page is
// hidden. What repeats while nothing else happens (ripples, CSS rings) does so on one grid, so that it costs one
// composited frame a step, not one for each of them.

// One step of everything that repeats while the map is idle, in ms. styles.css has the same: every `steps()` there
// is one of these long.
export const BEAT_MS = 1000 / 15;
// Without input for this long the objects stop floating.
export const REST_MS_IDLE = 8000;

// #region frame gate
export type Host = { request: (run: (now: number) => void) => number; cancel: (id: number) => void; hidden: () => boolean };
// `dirty` is written where a plain flag was: setting it asks for a frame, `run` is called in it.
export type Gate = { dirty: { current: boolean }; flush: (now: number) => void; wake: () => void; stop: () => void; start: (run: (now: number) => void) => void };
export function createGate(host: Host): Gate {
  let value = true, id = 0, run: ((now: number) => void) | null = null;
  const wake = () => {
    if (!id && run && value && !host.hidden()) id = host.request(tick);
  };
  const flush = (now: number) => { if (value && run) { value = false; run(now); } };
  function tick(now: number) { id = 0; flush(now); }
  return {
    dirty: { get current() { return value; }, set current(next: boolean) { value = next; if (next) wake(); } },
    flush, wake,
    start(next) { run = next; wake(); },
    stop() { if (id) host.cancel(id); id = 0; run = null; },
  };
}
// #endregion

// #region the float's rest
// The clock the float runs by. It stands while nobody has touched anything, and goes on from where it stood.
export type Rest = { time: (now: number) => number; resting: () => boolean; input: (now: number) => boolean; check: (now: number) => void; left: (now: number) => number };
export function createRest(now: number, after = REST_MS_IDLE): Rest {
  let last = now, lag = 0, stood: number | null = null;
  return {
    time: (at) => stood ?? at - lag,
    resting: () => stood !== null,
    input(at) { // true: it was resting
      last = at;
      if (stood === null) return false;
      lag = at - stood; stood = null;
      return true;
    },
    check(at) { if (stood === null && at - last >= after) stood = at - lag; },
    left: (at) => (stood === null ? Math.max(0, last + after - at) : Infinity),
  };
}
// #endregion

// How long from `now` to just before the next step of the grid that is at least `gap` ms away.
export function toBeat(now: number, gap: number = 0, early = 8): number {
  const next = Math.ceil((now + gap + early) / BEAT_MS) * BEAT_MS;
  return next - early - now;
}

// #region CSS loops on the grid
// The rings that repeat are put on the grid: each step of theirs then falls in the same composited frame. A CSS
// animation starts when its element gets it and again when it resumes, so each start and each state change moves
// what runs onto the grid, by under a step.
const BEATEN = new Set(["cm-spin", "cm-need", "ctdot"]);
export const onBeat = (start: number): number => Math.round(start / BEAT_MS) * BEAT_MS;
export function keepBeat(doc: Document = document): () => void {
  let due: ReturnType<typeof setTimeout> | undefined;
  const align = () => {
    due = undefined;
    for (const a of doc.getAnimations()) {
      if (!BEATEN.has((a as CSSAnimation).animationName) || a.playState !== "running" || typeof a.startTime !== "number") continue;
      const start = onBeat(a.startTime);
      if (Math.abs(start - a.startTime) > 0.5) a.startTime = start;
    }
  };
  const soon = () => { due ??= setTimeout(align, 100); }; // once the animation is ready and has a start time
  const HEARD = ["animationstart", "transitionrun"] as const;
  for (const type of HEARD) doc.addEventListener(type, soon, true);
  soon();
  return () => { clearTimeout(due); for (const type of HEARD) doc.removeEventListener(type, soon, true); };
}
// #endregion
