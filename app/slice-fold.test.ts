import { test, expect } from "bun:test";
import { foldInSlices } from "./slice-fold";

test("a long fold pauses every slice and ends where a plain one would", async () => {
  let clock = 0, pauses = 0;
  const events = Array.from({ length: 100 }, (_, i) => i);
  const out = await foldInSlices(events, [] as number[], (acc, e) => { clock += 1; return [...acc, e]; }, 8, async () => { pauses++; }, () => clock);
  expect(out).toEqual(events);
  expect(pauses).toBe(13); // one before the first slice, one each 8 ms after
});
