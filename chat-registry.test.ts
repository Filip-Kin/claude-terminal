// chat-registry.test.ts — invariants of the single chat registry owner and reaper guards.
import { test, expect } from "bun:test";
import { ChatRegistry, type RegistryEntry } from "./chat-registry.ts";
import { getOrCreate, get, discard, type AppEvent } from "./app-runner.ts";

class FakeConv implements RegistryEntry {
  dropped = false;
  lastActivity = Date.now();
  private closed = false;
  private subs = 0;
  constructor(public id: string) {}
  isClosed(): boolean { return this.closed; }
  hasSubscribers(): boolean { return this.subs > 0; }
  close(): void { this.closed = true; }
  reopen(): void { this.closed = false; }
  setSubs(n: number): void { this.subs = n; }
}

test("getOrCreate returns the existing object and refreshes lastActivity", () => {
  const reg = new ChatRegistry<FakeConv>();
  const a = reg.getOrCreate("s1", (id) => new FakeConv(id));
  expect(a.created).toBe(true);
  a.conv.lastActivity = 1;
  const b = reg.getOrCreate("s1", (id) => new FakeConv(id));
  expect(b.created).toBe(false);
  expect(b.conv).toBe(a.conv);
  expect(a.conv.lastActivity).toBeGreaterThan(1);
});

test("drop refuses a non-closed conversation; discard closes then drops all keys", () => {
  const reg = new ChatRegistry<FakeConv>();
  const { conv } = reg.getOrCreate("temp-1", (id) => new FakeConv(id));
  expect(reg.alias("real-1", conv)).toBe(true);
  expect(reg.claimRun(conv)).toBe("ok");
  expect(reg.drop(conv)).toBe(false);
  expect(conv.dropped).toBe(false);
  expect(reg.get("temp-1")).toBe(conv);

  expect(reg.discard("temp-1")).toBe(conv);
  expect(conv.isClosed()).toBe(true);
  expect(conv.dropped).toBe(true);
  expect(reg.get("temp-1")).toBeUndefined();
  expect(reg.get("real-1")).toBeUndefined();
  expect(reg.claimRun(conv)).toBe("dropped");
});

test("reapIfIdle drops only closed conversations with no subscribers", () => {
  const reg = new ChatRegistry<FakeConv>();
  const { conv } = reg.getOrCreate("s2", (id) => new FakeConv(id));
  expect(reg.reapIfIdle(conv)).toBe(false);
  conv.close();
  conv.setSubs(1);
  expect(reg.reapIfIdle(conv)).toBe(false);
  conv.setSubs(0);
  expect(reg.reapIfIdle(conv)).toBe(true);
  expect(conv.dropped).toBe(true);
  expect(reg.get("s2")).toBeUndefined();
});

test("alias never displaces a live conversation and cleans up a closed one", () => {
  const reg = new ChatRegistry<FakeConv>();
  const { conv: a } = reg.getOrCreate("id-a", (id) => new FakeConv(id));
  const { conv: b } = reg.getOrCreate("id-b", (id) => new FakeConv(id));
  expect(reg.alias("id-a", b)).toBe(false);
  expect(reg.get("id-a")).toBe(a);

  a.close();
  expect(reg.alias("id-a", b)).toBe(true);
  expect(a.dropped).toBe(true);
  expect(reg.get("id-a")).toBe(b);
});

test("claimRun enforces at most one live process per id even for unregistered or mutated objects", () => {
  const reg = new ChatRegistry<FakeConv>();
  const { conv: a } = reg.getOrCreate("s4", (id) => new FakeConv(id));
  expect(reg.claimRun(a)).toBe("ok");

  const twin = new FakeConv("s4");
  expect(reg.claimRun(twin)).toBe("duplicate");

  // Even after releasing active run, another non-closed registered conversation blocks a twin.
  reg.releaseRun(a);
  expect(reg.claimRun(twin)).toBe("duplicate");

  // Once closed and discarded, a new object can claim cleanly.
  reg.discard("s4");
  expect(reg.claimRun(a)).toBe("dropped");
  expect(reg.claimRun(twin)).toBe("ok");
});

test("reaper guards: internal hooks do not count as subscribers; init re-keys; busy, waiting and activity tracked", async () => {
  type Emitter = { emit(e: AppEvent): void };
  const c1 = getOrCreate("reaper-conv-1", { cwd: "/tmp" });
  const c2 = getOrCreate("reaper-conv-2", { cwd: "/tmp" });
  const c3 = getOrCreate("reaper-conv-3", { cwd: "/tmp" });
  const c4 = getOrCreate("reaper-conv-4", { cwd: "/tmp" });
  try {
    // 1. Fresh conversation has no client subscribers despite getOrCreate's internal onEvent hook.
    expect(c1.hasSubscribers()).toBe(false);
    const off1 = c1.subscribe(() => {});
    expect(c1.hasSubscribers()).toBe(true);
    off1();
    expect(c1.hasSubscribers()).toBe(false);

    const off2 = c1.subscribe(() => {});
    const off3 = c1.subscribe(() => {});
    off2();
    expect(c1.hasSubscribers()).toBe(true);
    off3();
    expect(c1.hasSubscribers()).toBe(false);

    // 2. Internal hook re-keys the conversation on init without counting as a subscriber.
    (c2 as unknown as Emitter).emit({ t: "init", sessionId: "reaper-real-session-id", model: "opus", cwd: "/tmp" });
    expect(get("reaper-real-session-id")).toBe(c2);
    expect(c2.hasSubscribers()).toBe(false);

    // 3. Sweeper guards: working (busy) or parked on an open card (waiting).
    c3.setPhase("thinking");
    expect(c3.statusInfo().busy).toBe(true);
    c3.setPhase("idle");
    expect(c3.statusInfo().busy).toBe(false);
    const w = c3.requestWidget("echo", "pad", {});
    expect(c3.statusInfo().waiting).toBe(true);
    c3.close();
    expect(await w).toEqual({ cancelled: true });

    // 4. Streamed output refreshes lastActivity so a quiet-client long turn does not look idle.
    c4.lastActivity = Date.now() - 60 * 60_000;
    (c4 as unknown as Emitter).emit({ t: "text_delta", text: "x" });
    expect(Date.now() - c4.lastActivity).toBeLessThan(1000);
  } finally {
    for (const id of ["reaper-conv-1", "reaper-conv-2", "reaper-conv-3", "reaper-conv-4"]) discard(id);
  }
});
