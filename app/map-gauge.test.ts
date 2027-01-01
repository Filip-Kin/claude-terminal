import { test, expect } from "bun:test";
import { angleOf, arcPath, dialScale, dialsOf, levelOf, rateParts, rateShare, useOf, DIAL_PX, DIAL_PX_NARROW, RATE_EMPTY, RATE_FULL, SHOW, SWEEP } from "./map-gauge";
import { DIAL_R } from "./map-kinds";
import type { MapObject } from "./map-model";

const machine = (over: Partial<MapObject> = {}): MapObject => ({
  id: "machine:a", kind: "machine", label: "a", weight: 0.1,
  detail: { rows: [{ label: "CPU", value: "97%" }, { label: "Memory", value: "51%" }, { label: "Disk", value: "124.5 MB/s" }, { label: "Network", value: "380 kB/s" }] }, ...over,
});

test("a value is its share of the arc, coloured by load", () => {
  expect([angleOf(0), angleOf(0.5), angleOf(1), angleOf(1.26), angleOf(-1), angleOf(NaN)]).toEqual([0, SWEEP / 2, SWEEP, SWEEP, 0, 0]);
  expect([0, 0.59, 0.6, 0.84, 0.85, 1].map(levelOf)).toEqual(["calm", "calm", "warm", "warm", "hot", "hot"]);
  // 270 degrees from the lower left to the lower right, the long way over the top
  expect(arcPath(100)).toBe("M-70.71 70.71A100 100 0 1 1 70.71 70.71");
  expect(arcPath(10, 0, 360).match(/A/g)).toHaveLength(2);
});

test("the numbers are read from what the server sends", () => {
  expect(useOf(machine())).toEqual({ cpu: 0.97, mem: 0.51, disk: 124.5e6, net: 380e3 });
  expect(useOf({ kind: "process", sub: "coc-bot · CPU 130%" })).toEqual({ cpu: 1.3 });
  expect(useOf({ kind: "container", sub: "CPU 5%" })).toEqual({ cpu: 0.05 });
  expect(useOf({ kind: "chat", sub: "Opus" })).toEqual({});
  expect(useOf({ kind: "machine", detail: { rows: [{ label: "CPU", value: "n/a" }] } })).toEqual({});
});

test("a rate's dial is a fixed log scale, whatever was seen before: 10 kB/s empty, 1 GB/s full", () => {
  expect([rateShare(0), rateShare(RATE_EMPTY), rateShare(RATE_FULL), rateShare(5e9)]).toEqual([0, 0, 1, 1]);
  expect(rateShare(1e6)).toBeCloseTo(0.4);
  const disk = (v: string) => dialsOf(machine({ detail: { rows: [{ label: "Disk", value: v }] } })).io[0].fill!;
  expect(disk("2.0 MB/s")).toBeLessThan(0.5); // the first sight of a quiet disk is not a full dial
  expect(disk("8.0 MB/s")).toBeLessThan(0.6);
  expect(disk("2.0 MB/s")).toBe(disk("2.0 MB/s"));
  expect(rateParts(124.5e6)).toEqual({ n: "125", unit: "MB/s" });
  expect(rateParts(3.7e6)).toEqual({ n: "3.7", unit: "MB/s" });
});

test("a machine that does not answer has its tracks and nothing in them", () => {
  const off = dialsOf(machine({ status: "off", dim: true }));
  expect([off.off, off.cpu, off.mem, off.io.map((d) => [d.name, d.fill])]).toEqual([true, undefined, undefined, [["Disk", undefined], ["Network", undefined]]]);
  expect(dialsOf(machine({ status: "off" })).cpu).toBe(0.97); // "off" alone is every machine's status
});

test("from far out the dials keep a size on screen at which their numbers show in full; disk and network come later, all at once", () => {
  for (const narrow of [false, true]) for (const k of [0.02, 0.035, 0.045, 0.06, 0.09, 0.2]) {
    const across = 2 * DIAL_R * dialScale(k, narrow) * k;
    expect(across).toBeGreaterThanOrEqual((narrow ? DIAL_PX_NARROW : DIAL_PX) - 0.5);
    expect(across).toBeGreaterThanOrEqual(SHOW.numbers[1]);
    if (k <= 0.09) expect(across).toBeLessThan(SHOW.io[0]);
  }
  expect(2 * DIAL_R * 0.5).toBeGreaterThanOrEqual(SHOW.io[1]); // at zoom 0.5 disk and network are whole
  expect(SHOW.io[1] - SHOW.io[0]).toBeLessThanOrEqual(16);     // and hardly ever half there
  expect(dialScale(1, false)).toBe(1);
});
