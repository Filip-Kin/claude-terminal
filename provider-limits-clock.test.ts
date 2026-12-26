import { expect, test } from "bun:test";
import { cachedLimits, followLimits } from "./provider-ration";
import type { LoadedProvider } from "./plugins";

test("a turn's end reads the limits once more, after a reading that was under way", async () => {
  let n = 0;
  const p = { spec: { id: "clock-fake", plans: { limitGroup: () => "g", limits: async () => { const v = ++n; await Bun.sleep(30); return { fiveHour: { utilization: v, resetsAt: null } }; } } } } as unknown as LoadedProvider;
  const read = () => cachedLimits(p, "shared", null, "model-a");
  const end = followLimits(p, "shared", null, "model-b"); // same group, so the same reading as the page's
  expect(read().value).toBeUndefined(); // starts reading 1
  end(); // the turn ends while reading 1 runs: that one may be from before the end
  await Bun.sleep(45);
  expect(read().value?.fiveHour?.utilization).toBe(1);
  expect(read().running).toBeDefined(); // the page is told that a newer one is on its way
  await Bun.sleep(60);
  expect(read().value?.fiveHour?.utilization).toBe(2);
  await Bun.sleep(40);
  expect(n).toBe(2);
});
