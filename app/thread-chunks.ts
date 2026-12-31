// The chat thread in chunks. A long chat is thousands of blocks, and React compares every child of a list
// each time the list changes: loading 50 older blocks re-rendered all the ones already there, so scrolling
// up stalled longer the further one went. A chunk whose own items did not change keeps its element, and
// React skips it whole.

export const CHUNK = 30; // items per chunk, more when the next allowed cut is further on

// Where the chunks start. A cut depends only on the items before and right at it, so a chat that grows at
// the end keeps its cuts. `joined(i)`: no cut before item i.
export function chunkStarts(count: number, joined: (i: number) => boolean, size = CHUNK): number[] {
  const starts = count > 0 ? [0] : [];
  for (let at = size; at < count; at += size) {
    while (at < count && joined(at)) at++;
    if (at < count) starts.push(at);
  }
  return starts;
}

// Which chunk holds item `i`: the last one that starts at or before it.
export function chunkOf(starts: readonly number[], i: number): number {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= i) lo = mid; else hi = mid - 1; }
  return lo;
}

// Keeps one value per chunk start for as long as everything it was made from is the same.
export class ChunkCache<T> {
  private rows = new Map<number, { deps: unknown[]; value: T }>();
  get(start: number, deps: unknown[], make: () => T): T {
    const row = this.rows.get(start);
    if (row && row.deps.length === deps.length && row.deps.every((d, k) => Object.is(d, deps[k]))) return row.value;
    const value = make();
    this.rows.set(start, { deps, value });
    return value;
  }
  // Drops the chunks that are no longer drawn.
  keep(starts: ReadonlySet<number>): void { for (const k of this.rows.keys()) if (!starts.has(k)) this.rows.delete(k); }
}
