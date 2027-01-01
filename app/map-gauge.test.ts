import { test, expect } from "bun:test";
import { angleOf, arcPath, dialScale, dialsOf, levelOf, peakOf, rateParts, useOf, DIAL_PX_NARROW, LEAST_PEAK, SHOW, SWEEP } from "./map-gauge";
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

test("a rate is full at the most its own machine has done", () => {
  const peaks = new Map<string, number>();
  expect(peakOf(peaks, "a", 10e3)).toBe(LEAST_PEAK); // a quiet link does not read as full
  expect([peakOf(peaks, "a", 4e6), peakOf(peaks, "a", 1e6), peakOf(peaks, "b", 2e6)]).toEqual([4e6, 4e6, 2e6]);
  const seen = new Map<string, number>(), disk = (v: string) => dialsOf(machine({ detail: { rows: [{ label: "Disk", value: v }] } }), seen).io[0].fill;
  expect([disk("8.0 MB/s"), disk("2.0 MB/s")]).toEqual([1, 0.25]);
  expect(rateParts(124.5e6)).toEqual({ n: "125", unit: "MB/s" });
  expect(rateParts(3.7e6)).toEqual({ n: "3.7", unit: "MB/s" });
});

test("a machine that does not answer has its tracks and nothing in them", () => {
  const off = dialsOf(machine({ status: "off", dim: true }), new Map());
  expect([off.off, off.cpu, off.mem, off.io.map((d) => [d.name, d.fill])]).toEqual([true, undefined, undefined, [["Disk", undefined], ["Network", undefined]]]);
  expect(dialsOf(machine({ status: "off" }), new Map()).cpu).toBe(0.97); // "off" alone is every machine's status
});

test("from far out the dials keep a size on screen, with no text", () => {
  for (const narrow of [false, true]) for (const k of [0.045, 0.06, 0.09, 0.2, 1]) {
    const across = 2 * DIAL_R * dialScale(k, narrow) * k;
    expect(across).toBeGreaterThanOrEqual(DIAL_PX_NARROW - 2);
    if (k <= 0.09) expect(across).toBeLessThan(SHOW.numbers[0]);
  }
  expect(dialScale(1, false)).toBe(1);
});
