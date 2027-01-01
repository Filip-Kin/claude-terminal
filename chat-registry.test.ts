// chat-registry.test.ts — invariants of the single chat registry owner.
import { test, expect } from "bun:test";
import { ChatRegistry, type RegistryEntry } from "./chat-registry.ts";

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
  expect(reg.isActive(conv)).toBe(false);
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

test("replace closes and drops the previous entry and refuses a dropped replacement", () => {
  const reg = new ChatRegistry<FakeConv>();
  const { conv: a } = reg.getOrCreate("s3", (id) => new FakeConv(id));
  const b = new FakeConv("s3");
  expect(reg.replace("s3", b)).toBe(true);
  expect(a.isClosed()).toBe(true);
  expect(a.dropped).toBe(true);
  expect(reg.get("s3")).toBe(b);

  const c = new FakeConv("s3");
  c.dropped = true;
  expect(reg.replace("s3", c)).toBe(false);
  expect(reg.get("s3")).toBe(b);
});

test("claimRun enforces at most one live process per id even for unregistered or mutated objects", () => {
  const reg = new ChatRegistry<FakeConv>();
  const { conv: a } = reg.getOrCreate("s4", (id) => new FakeConv(id));
  expect(reg.claimRun(a)).toBe("ok");

  const twin = new FakeConv("s4");
  expect(reg.claimRun(twin)).toBe("duplicate");
  expect(reg.isActive(twin)).toBe(false);

  // Even after releasing active run, another non-closed registered conversation blocks a twin.
  reg.releaseRun(a);
  expect(reg.claimRun(twin)).toBe("duplicate");

  // Once closed and discarded, a new object can claim cleanly.
  reg.discard("s4");
  expect(reg.claimRun(a)).toBe("dropped");
  expect(reg.claimRun(twin)).toBe("ok");
  expect(reg.isActive(twin)).toBe(true);
});
