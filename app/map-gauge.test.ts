import { test, expect } from "bun:test";
import { angleOf, arcPath, captionsAt, dialsOf, levelOf, rateParts, rateShare, useOf, RATE_EMPTY, RATE_FULL, SHOW, SWEEP } from "./map-gauge";
import { DIAL_R } from "./map-kinds";
import { arrange, type PaintHub } from "./map-paint";
import { HUB } from "./map-zoom";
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

// how wide a hub's mark is on the screen at `k`
const across = (dials: boolean, k: number, narrow: boolean, count = 40) => {
  const hub: PaintHub = { id: "x", x: 0, y: 0, r: 500, chars: 4, top: 0, count, weight: 0.5, status: "idle", lively: false, ring: false, dials };
  return 2 * arrange({ hubs: [hub], items: [], size: { w: narrow ? 412 : 1440, h: 900 }, narrow }, k).hubs[0].markR * k;
};

test("far out a machine is exactly as big as a project with the same in it", () => {
  for (const narrow of [false, true]) for (const k of [0.02, 0.035, 0.056, 0.09]) {
    expect(across(true, k, narrow)).toBeCloseTo(across(false, k, narrow), 6);
    expect(across(true, k, narrow)).toBeLessThan(SHOW.numbers[0]); // arcs alone
    // and with next to nothing in it, no smaller than an idle project of a few things
    for (const few of [0, 1, 3]) expect(across(true, k, narrow, few)).toBeGreaterThanOrEqual(across(false, k, narrow, 6));
  }
});

test("no least size: from where it stands by itself a machine's size on screen goes with the zoom", () => {
  for (const narrow of [false, true]) {
    for (const k of [HUB[1] * 1.2, 0.8, 1, 2]) expect(across(true, k, narrow) / k).toBeCloseTo(across(true, 1, narrow), 6);
    let was = 0;
    for (let k = 0.02; k < 2; k *= 1.1) { const now = across(true, k, narrow); expect(now).toBeGreaterThanOrEqual(was - 0.5); was = now; }
  }
  expect(across(true, 1, false)).toBeLessThanOrEqual(2 * DIAL_R);
  expect(across(true, 1, false)).toBeGreaterThanOrEqual(SHOW.io[1]); // close up disk and network are whole
});

const css = await Bun.file(new URL("./styles.css", import.meta.url)).text();
const size = (rule: string): number => Number(new RegExp(rule.replace(/[.]/g, "\\.") + " \\{[^}]*font-size: (\\d+)px").exec(css)![1]);

test("a number never stands without its name, and the name is 8px or more", () => {
  const [from] = SHOW.numbers;
  expect([from - 1, from, SHOW.stack - 1, SHOW.stack, SHOW.names[0] - 1, SHOW.names[0], 600].map(captionsAt)).toEqual(["none", "one", "one", "stack", "stack", "beside", "beside"]);
  // a name's size on screen at the narrowest dials of its place: units of a 2 * DIAL_R wide drawing
  const px = (units: number, across: number) => (units * across) / (2 * DIAL_R);
  expect(px(size(".cm-slot.cap-one .cm-dials .cm-over"), from)).toBeGreaterThanOrEqual(8);
  expect(px(size(".cm-slot.cap-stack .cm-dials .cm-over"), SHOW.stack)).toBeGreaterThanOrEqual(8);
  expect(px(size(".cm-dials .cm-cap"), SHOW.names[0])).toBeGreaterThanOrEqual(8);
  expect(SHOW.numbers[1]).toBe(64); // not faint for long
  // alone, it is the first number: the processor
  expect(css).toContain(".cm-slot.cap-one .cm-dials .first ~ .second { display: none; }");
});
