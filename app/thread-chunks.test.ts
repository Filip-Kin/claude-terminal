import { test, expect } from "bun:test";
import { chunkStarts, chunkOf, ChunkCache } from "./thread-chunks";

const never = () => false;

test("chunks cover every item, and a run is never cut", () => {
  expect(chunkStarts(0, never)).toEqual([]);
  expect(chunkStarts(30, never)).toEqual([0]);
  expect(chunkStarts(95, never)).toEqual([0, 30, 60, 90]);
  expect(chunkStarts(95, (i) => i > 25 && i <= 40)).toEqual([0, 41, 71]);
  expect(chunkStarts(50, (i) => i > 10)).toEqual([0]);
});

test("a chat that grows at the end keeps its cuts", () => {
  const joined = (i: number) => i % 7 < 4;
  for (let n = 1; n < 400; n++) { const a = chunkStarts(n, joined), b = chunkStarts(n + 1, joined); expect(b.slice(0, a.length)).toEqual(a); }
});

test("chunkOf finds the chunk of an item", () => {
  const s = [0, 41, 71];
  expect([0, 40, 41, 70, 71, 500].map((i) => chunkOf(s, i))).toEqual([0, 0, 1, 1, 2, 2]);
});

// The scroll lag of 2026-12-31: loading older blocks and adding one at the end each redrew the whole thread.
test("only a chunk with a changed item is made again", () => {
  const cache = new ChunkCache<object>();
  let made: number[] = [];
  const draw = (items: object[], from: number) => {
    made = [];
    const starts = chunkStarts(items.length, never), first = chunkOf(starts, from);
    return starts.slice(first).map((a, k) => { const b = starts[first + k + 1] ?? items.length; return cache.get(a, [b, items[a - 1], ...items.slice(a, b), items[b]], () => { made.push(a); return {}; }); });
  };
  let items = Array.from({ length: 300 }, () => ({}));
  const before = draw(items, 240);
  expect(made).toEqual([240, 270]);
  const grown = draw(items, 180); // 60 older ones
  expect(made).toEqual([180, 210]);
  expect(grown.slice(2)).toEqual(before); expect(grown[3]).toBe(before[1]!);
  items = [...items, {}]; draw(items, 180); // a new one at the end
  expect(made).toEqual([270, 300]);
  items = items.map((x, i) => (i === 200 ? {} : x)); draw(items, 180); // one in the middle
  expect(made).toEqual([180]);
  cache.keep(new Set([300])); draw(items, 270);
  expect(made).toEqual([270]);
});
