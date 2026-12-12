import { test, expect } from "bun:test";
import { pickRationTrack, RATION_SHOW_BELOW, type RationTrack } from "./ration-pick.ts";

const t = (remaining: number, over: Partial<RationTrack> = {}): RationTrack =>
  ({ active: true, spent: remaining <= 0, used: 0, allowance: 0, remaining, nextAtLabel: null, ...over });
const off: RationTrack = t(0, { active: false, spent: false });

test("threshold is 10", () => expect(RATION_SHOW_BELOW).toBe(10));
test("weekly 42.07 + fable 40.80, Fable selected: no bar", () => {
  expect(pickRationTrack({ weekly: t(42.07), fable: t(40.8) }, true)).toBeNull();
});
test("weekly 8 + fable 6, Fable selected: fable only", () => {
  expect(pickRationTrack({ weekly: t(8), fable: t(6) }, true)?.name).toBe("fable");
});
test("weekly 8 + fable 6, Fable not selected: weekly", () => {
  expect(pickRationTrack({ weekly: t(8), fable: t(6) }, false)?.name).toBe("weekly");
});
test("weekly 6 + fable 8, selected: weekly", () => {
  expect(pickRationTrack({ weekly: t(6), fable: t(8) }, true)?.name).toBe("weekly");
});
test("weekly 42 + fable 6, selected: fable", () => {
  expect(pickRationTrack({ weekly: t(42), fable: t(6) }, true)?.name).toBe("fable");
});
test("weekly 42 + fable 6, not selected: no bar", () => {
  expect(pickRationTrack({ weekly: t(42), fable: t(6) }, false)).toBeNull();
});
test("weekly spent: weekly", () => {
  expect(pickRationTrack({ weekly: t(0), fable: t(30) }, true)?.name).toBe("weekly");
  expect(pickRationTrack({ weekly: t(-2), fable: null }, false)?.name).toBe("weekly");
});
test("fable inactive or null", () => {
  expect(pickRationTrack({ weekly: t(5), fable: off }, true)?.name).toBe("weekly");
  expect(pickRationTrack({ weekly: t(5), fable: null }, true)?.name).toBe("weekly");
  expect(pickRationTrack({ weekly: t(50), fable: off }, true)).toBeNull();
});
test("weekly inactive + fable 5, selected: fable", () => {
  expect(pickRationTrack({ weekly: off, fable: t(5) }, true)?.name).toBe("fable");
  expect(pickRationTrack({ weekly: null, fable: t(5) }, false)).toBeNull();
});
test("exactly 10: no bar", () => {
  expect(pickRationTrack({ weekly: t(10), fable: null }, false)).toBeNull();
  expect(pickRationTrack({ weekly: t(9.99), fable: null }, false)?.name).toBe("weekly");
});
test("tie goes to weekly", () => {
  expect(pickRationTrack({ weekly: t(5), fable: t(5) }, true)?.name).toBe("weekly");
});
test("no tracks", () => {
  expect(pickRationTrack(null, true)).toBeNull();
});
