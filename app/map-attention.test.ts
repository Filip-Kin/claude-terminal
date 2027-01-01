// A tap on a project marked Waiting or Ready: which chat it goes to, and the next.
import { expect, test } from "bun:test";
import { nextOf, queueOf, track, type Asking } from "./map-attention";
import type { MapStatus } from "./map-model";

const chat = (id: string, status: MapStatus, at: number, over: { noticed?: boolean; group?: string } = {}) => ({ id, status, at, group: "project:p", ...over });
const none: ReadonlyMap<string, Asking> = new Map();
const go = (queue: string[], times: number) => { const out: (string | null)[] = []; let last: string | null = null; for (let i = 0; i < times; i++) out.push((last = nextOf(queue, last))); return out; };

test("one waiting chat: every tap goes to it", () => {
  const all = [chat("a", "busy", 1), chat("b", "waiting", 2)];
  expect(go(queueOf(all, "project:p", "waiting", none), 3)).toEqual(["b", "b", "b"]);
});

test("several waiting: the one waiting longest first, each further tap the next, then round again", () => {
  const all = [chat("new", "waiting", 300), chat("old", "waiting", 100), chat("mid", "waiting", 200), chat("ready", "ready", 1), chat("else", "waiting", 1, { group: "project:q" }), chat("note", "waiting", 50, { noticed: true })];
  const queue = queueOf(all, "project:p", "waiting", none);
  expect(queue).toEqual(["old", "mid", "new", "note"]); // a question before a notice
  expect(go(queue, 5)).toEqual(["old", "mid", "new", "note", "old"]);
});

test("the order is since when each asks, not since its last line", () => {
  const first = track(none, [chat("a", "waiting", 100), chat("b", "waiting", 200)], 500, 10);
  const later = [chat("a", "waiting", 900), chat("b", "waiting", 200)]; // a still writes while its question is open
  expect(queueOf(later, "project:p", "waiting", track(first, later, 1000, 20))).toEqual(["a", "b"]);
});

test("one answered goes from the round; finished chats are gone through the same way", () => {
  expect(nextOf(["b", "c"], "a")).toBe("b");
  expect(nextOf([], "a")).toBeNull();
  expect(queueOf([chat("y", "ready", 9), chat("x", "ready", 3), chat("w", "waiting", 1)], "project:p", "ready", none)).toEqual(["x", "y"]);
});

test("an arrival is one: it keeps its moment while the state stays", () => {
  const a = track(none, [chat("a", "waiting", 1)], 5, 1000);
  const b = track(a, [chat("a", "waiting", 7)], 9, 5000);
  expect(b.get("a")!.born).toBe(1000);
  const gone = track(b, [chat("a", "busy", 8)], 10, 6000);
  expect(gone.size).toBe(0);
  expect(track(gone, [chat("a", "ready", 9)], 11, 7000).get("a")).toEqual({ ring: "ready", since: 9, born: 7000 });
});
