import { expect, test } from "bun:test";
import { flowing, flowStarts, FLOW_MS } from "./map-flow";

test("a busy wire moves once, as its flow starts, and is then lit without moving", () => {
  const last = new Map<string, number>(), e = (ts: number) => ({ from: "b", to: "a", ts });
  expect(flowStarts([e(0), e(500)], last)).toHaveLength(1);
  for (let t = 1000; t < 200_000; t += 4000) expect(flowStarts([e(t)], last)).toEqual([]);
  expect(flowing(last, 200_000)).toEqual([["a", "b"]]);
  expect(flowing(last, 200_000 + FLOW_MS)).toEqual([]);
  expect(flowStarts([e(400_000)], last)).toHaveLength(1);
});
