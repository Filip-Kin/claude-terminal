import { test, expect } from "bun:test";
import { dialMost, dialRadius, DIAL_SHARE } from "./map-gauge";
import { CHROME_PX, TEXT_MOST, LINE_PX, textScale, windowRows } from "./map-window";
import { CLOSED_MOST, closedDisc } from "./map-zoom";

test("a machine's dial is a share of its open circle, up to a share of the screen", () => {
  const at = (k: number, over = {}) => dialRadius({ markR: 150, R: 1000, k, open: 1, short: 900, ...over });
  expect(at(0.2, { open: 0 })).toBe(150); // closed: as from far out
  expect(at(0.2)).toBeCloseTo(DIAL_SHARE * 1000); // a share of the radius
  expect(at(0.2, { R: 600 })).toBeCloseTo(DIAL_SHARE * 600);
  expect(at(0.4) * 0.4 * 2).toBeCloseTo(dialMost(900)); // no more of the screen than this
  expect(at(2)).toBe(150); // deep in, the dials' own size
  expect(at(0.2, { room: 200 })).toBe(200); // clear of a stack beside it
  expect(at(0.2, { room: -5 })).toBe(150);
  expect(at(0.2, { open: 0.5 })).toBeCloseTo((150 + DIAL_SHARE * 1000) / 2);
  // on the screen it only grows as the map is zoomed into
  let was = 0;
  for (let k = 0.1; k < 3; k *= 1.05) { const px = 2 * at(k) * k; expect(px).toBeGreaterThanOrEqual(was - 1e-9); was = px; }
});

test("zoomed into, a window's type stays a readable size and it holds more lines", () => {
  expect(textScale(0.5)).toBe(1);
  expect(textScale(1)).toBe(1);
  for (const k of [1.4, 2, 3.3, 5]) {
    const px = LINE_PX * k * textScale(k);
    expect(px).toBeLessThanOrEqual(TEXT_MOST + 1e-9);
    expect(px).toBeGreaterThan(TEXT_MOST / 1.11);
  }
  expect(windowRows(160, 1)).toBe(Math.floor((160 - CHROME_PX) / 14));
  expect(windowRows(160, textScale(3))).toBeGreaterThan(3 * windowRows(160, 1));
});

test("a closed project's mark grows with the zoom and is unchanged from far out", () => {
  expect(closedDisc(20, 0.07) * 0.07).toBeCloseTo(20);
  expect(closedDisc(20, 0.09) * 0.09).toBeCloseTo(20);
  expect(closedDisc(20, 0.24) * 0.24).toBeCloseTo(48);
  expect(closedDisc(56, 0.4) * 0.4).toBeCloseTo(CLOSED_MOST * 0.4);
});
