import { expect, test } from "bun:test";
import { panelWidth, readWidth } from "./map-width";

test("the panel is 420 wide at 1440, wider on a wider screen, and never takes the map", () => {
  expect([1440, 1920, 2519, 3840].map((w) => panelWidth(null, w))).toEqual([420, 557, 720, 720]);
  expect(panelWidth(null, 900)).toBe(420);
  expect(panelWidth(2000, 2519)).toBe(900);
  expect(panelWidth(800, 1100)).toBe(620);
  expect(panelWidth(100, 1440)).toBe(360);
});
test("a dragged width is remembered; anything else is none", () => {
  expect([readWidth("612"), readWidth(null), readWidth("x"), readWidth("-3")]).toEqual([612, null, null, null]);
});
