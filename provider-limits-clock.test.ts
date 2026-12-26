import { expect, test } from "bun:test";
import { cachedLimits, followLimits } from "./provider-ration";
import type { LoadedProvider } from "./plugins";

test("a turn's end reads the limits once more, after a reading that was under way", async () => {
  const gates: (() => void)[] = []; // each reading ends when its gate is opened
  const p = { spec: { id: "clock-fake", plans: { limitGroup: () => "g", limits: () => new Promise((r) => { const v = gates.length + 1; gates.push(() => r({ fiveHour: { utilization: v, resetsAt: null } })); }) } } } as unknown as LoadedProvider;
  const read = () => cachedLimits(p, "shared", null, "model-a");
  const settle = () => Bun.sleep(5);
  const end = followLimits(p, "shared", null, "model-b"); // same group, so the same reading as the page's
  expect(read().value).toBeUndefined(); // starts reading 1
  end(); // the turn ends while reading 1 runs: that one may be from before the end
  await settle();
  gates[0](); await settle();
  expect(read().value?.fiveHour?.utilization).toBe(1);
  expect(read().running).toBeDefined(); // the page is told that a newer one is on its way
  gates[1](); await settle();
  expect(read().value?.fiveHour?.utilization).toBe(2);
  expect(read().running).toBeUndefined();
  expect(gates).toHaveLength(2);
});
