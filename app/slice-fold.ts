// A long reduction done in slices, so that a transcript of many megabytes folded in the background holds up no
// frame: each slice runs for `budget` ms at most, and the next waits for the browser to have time.
export const idle = (): Promise<void> => new Promise((done) => {
  if (typeof requestIdleCallback === "function") requestIdleCallback(() => done(), { timeout: 500 });
  else setTimeout(done, 16);
});
export async function foldInSlices<A, E>(events: readonly E[], from: A, step: (acc: A, e: E) => A, budget = 8, pause: () => Promise<void> = idle, now: () => number = () => performance.now()): Promise<A> {
  let acc = from, began = -Infinity;
  for (const e of events) {
    if (now() - began >= budget) { await pause(); began = now(); }
    acc = step(acc, e);
  }
  return acc;
}
