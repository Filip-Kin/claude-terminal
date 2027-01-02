import { test, expect, describe } from "bun:test";
import { LIMITS, Preloader, knownTooLong, metered, rememberTooLong, type Deps, type Job } from "./preload";

function world(over: Partial<Deps> = {}) {
  let now = 0;
  const timers: { at: number; fn: () => void }[] = [];
  const read: { id: string; budget: number; aborted: boolean; finish: (bytes?: number) => Promise<void>; bytes: number }[] = [];
  const deps: Deps = {
    now: () => now,
    later: (fn, ms) => { const t = { at: now + ms, fn }; timers.push(t); return t; },
    cancel: (t) => { const i = timers.indexOf(t as (typeof timers)[number]); if (i >= 0) timers.splice(i, 1); },
    metered: () => false, blocked: () => false, held: () => false,
    read: (id, budget): Job => {
      let end = () => {};
      const done = new Promise<void>((r) => { end = r; });
      const run = { id, budget, aborted: false, bytes: 0, finish: async (bytes = 1000) => { run.bytes = bytes; end(); await done; await Promise.resolve(); await Promise.resolve(); } };
      read.push(run);
      return { done, used: () => run.bytes, abort: () => { run.aborted = true; end(); } };
    },
    ...over,
  };
  const to = (t: number) => {
    for (;;) {
      const due = timers.filter((x) => x.at <= t).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers.splice(timers.indexOf(due), 1); now = due.at; due.fn();
    }
    now = t;
  };
  return { deps, read, to, p: new Preloader() };
}
const ids = ["a", "b", "c", "d", "e"];

describe("when it may read", () => {
  test("nothing in the first 5 s", () => {
    const w = world(); w.p.start(ids, w.deps);
    w.to(LIMITS.afterStart - 1); expect(w.read).toHaveLength(0);
    w.to(LIMITS.afterStart); expect(w.read.map((r) => r.id)).toEqual(["a"]);
  });
  test("not within 2 s of a pointer or a key", () => {
    const w = world(); w.p.start(ids, w.deps);
    w.to(4500); w.p.input();
    w.to(6499); expect(w.read).toHaveLength(0);
    w.to(6500); expect(w.read).toHaveLength(1);
  });
  test("not while a turn runs or the page is hidden", () => {
    let blocked = true;
    const w = world({ blocked: () => blocked }); w.p.start(ids, w.deps);
    w.to(20_000); expect(w.read).toHaveLength(0);
    blocked = false; w.to(21_000); expect(w.read).toHaveLength(1);
  });
});

describe("an opened chat wins", () => {
  test("the read in flight is aborted, and taken up again 2 s after the load", () => {
    const w = world(); w.p.start(ids, w.deps); w.to(5000);
    const done = w.p.opening();
    expect(w.read[0]!.aborted).toBe(true);
    w.to(30_000); expect(w.read).toHaveLength(1);
    done();
    w.to(30_000 + LIMITS.afterLoad - 1); expect(w.read).toHaveLength(1);
    w.to(30_000 + LIMITS.afterLoad); expect(w.read.map((r) => r.id)).toEqual(["a", "a"]);
  });
  test("two loads: it waits for both, and one counted twice is one", () => {
    const w = world(); w.p.start(ids, w.deps);
    const one = w.p.opening(), two = w.p.opening();
    one(); one(); w.to(20_000); expect(w.read).toHaveLength(0);
    expect(w.p.loading).toBe(true);
    two(); w.to(22_000); expect(w.read).toHaveLength(1);
  });
});

describe("how much", () => {
  test("the three most recent", async () => {
    const w = world(); w.p.start(ids, w.deps); w.to(5000);
    for (let i = 0; i < 5; i++) await w.read[i]?.finish();
    expect(w.read.map((r) => r.id)).toEqual(["a", "b", "c"]);
  });
  test("10 MB in all, what an aborted read took included", async () => {
    const w = world(); w.p.start(ids, w.deps); w.to(5000);
    expect(w.read[0]!.budget).toBe(LIMITS.bytes);
    w.read[0]!.bytes = 4_000_000; w.p.opening()(); w.to(7000);
    expect(w.read[1]!.budget).toBe(6_000_000);
    await w.read[1]!.finish(6_000_000);
    expect(w.read).toHaveLength(2);
  });
  test("a chat that is open or in memory is not read", () => {
    const w = world({ held: (id) => id === "a" }); w.p.start(ids, w.deps); w.to(5000);
    expect(w.read.map((r) => r.id)).toEqual(["b"]);
  });
  test("nothing on a metered link", () => {
    expect([metered({ saveData: true }), metered({ type: "cellular" }), metered({ type: "wifi" }), metered(undefined)]).toEqual([true, true, false, false]);
    const w = world({ metered: () => true }); w.p.start(ids, w.deps); w.to(60_000);
    expect(w.read).toHaveLength(0);
  });
});

test("a chat that did not fit is not read again with that much or less", () => {
  const had = globalThis.localStorage, kept = new Map<string, string>();
  (globalThis as { localStorage: unknown }).localStorage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
  try {
    expect(knownTooLong("a", 10_000_000)).toBe(false);
    rememberTooLong("a", 2_000_000);
    expect([knownTooLong("a", 1_000_000), knownTooLong("a", 2_000_000), knownTooLong("a", 10_000_000), knownTooLong("b", 1)]).toEqual([true, true, false, false]);
  } finally { (globalThis as { localStorage: unknown }).localStorage = had; }
});
