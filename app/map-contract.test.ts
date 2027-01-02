import { test, expect } from "bun:test";
import { stackCount, slotOf } from "./chatmap-layout";
import { holdsKind, itemObject, tapAction } from "./map-tap";

test("a subagent's tap opens the panel on its transcript, never on its parent's chat", () => {
  expect(tapAction({ kind: "chat", label: "a", open: { chat: "c", spawned: "sub:1" } })).toEqual({ do: "panel", chat: "c", sub: "sub:1", name: "a" });
});

test("the notes' stack, sent as a branch stack, holds notes", () => {
  const stack = { id: "notes:coc-bot", kind: "branch-stack" };
  expect(holdsKind(stack)).toBe("note");
  expect(tapAction(itemObject(stack, { id: "note:a.md", label: "A note" })).do).toBe("info");
  expect(holdsKind({ id: "x", kind: "branch-stack" })).toBe("branch");
});

test("a stack's circle goes by its total, not by how much of the list has come", () => {
  const few = { kind: "past-stack", sub: "150", items: [{ id: "1", label: "1" }] }, all = { ...few, items: Array.from({ length: 150 }, (_, i) => ({ id: String(i), label: "x" })) };
  expect([stackCount(few), slotOf(few)!.w]).toEqual([150, slotOf(all)!.w]);
});
