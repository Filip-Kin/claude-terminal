import { describe, expect, test } from "bun:test";
import { isStatusThought, promoteStatusThoughts, type BlockLike } from "./status-thought";

const think = (text: string, bid?: string): BlockLike => ({ kind: "thinking", text, bid });
const tool: BlockLike = { kind: "tool" };
const picked = (items: BlockLike[]) => items.map((_, i) => i).filter((i) => isStatusThought(items, i));

describe("isStatusThought", () => {
  test("[thinking, thinking, tool] picks the status line", () => {
    expect(picked([think("reasoning"), think("The walk run is finished."), tool])).toEqual([1]);
  });
  test("a lone thinking block stays a thought", () => {
    expect(picked([think("reasoning"), tool, think("more"), tool])).toEqual([]);
  });
  test("live ids of one message", () => {
    expect(picked([think("a", "msg_A:0"), think("b", "msg_A:1")])).toEqual([1]);
  });
  test("live ids of two messages", () => {
    expect(picked([think("a", "msg_A:0"), think("b", "msg_B:0")])).toEqual([]);
  });
  test("replay uuid ids, adjacency decides", () => {
    expect(picked([think("a", "1f0c-aa:0"), think("b", "9d2e-bb:0"), tool])).toEqual([1]);
  });
  test("second block with no text yet", () => {
    expect(picked([think("a"), think("")])).toEqual([]);
    expect(picked([think("a"), think("  \n")])).toEqual([]);
  });
  test("empty first block still promotes the second", () => {
    expect(picked([think(""), think("status")])).toEqual([1]);
  });
  test("run of 3 picks only the second", () => {
    expect(picked([think("a"), think("b"), think("c")])).toEqual([1]);
  });
  test("a lone message before a pair does not block the pair", () => {
    expect(picked([think("a", "msg_A:0"), think("b", "msg_B:0"), think("c", "msg_B:1")])).toEqual([2]);
  });
});

describe("promoteStatusThoughts", () => {
  const up = (it: BlockLike): BlockLike => ({ kind: "assistant", text: it.text, bid: it.bid });
  test("swaps at the same index, leaves the source alone", () => {
    const items = [think("a"), think("status"), tool];
    const view = promoteStatusThoughts(items, up);
    expect(view.map((x) => x.kind)).toEqual(["thinking", "assistant", "tool"]);
    expect(view[0]).toBe(items[0]);
    expect(items[1].kind).toBe("thinking");
  });
  test("same object across calls, same array when nothing changes", () => {
    const items = [think("a"), think("status")];
    expect(promoteStatusThoughts(items, up)[1]).toBe(promoteStatusThoughts([...items, tool], up)[1]);
    const plain = [think("a"), tool];
    expect(promoteStatusThoughts(plain, up)).toBe(plain);
  });
});
