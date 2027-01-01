import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { rowPick } from "./map-row";

const main = readFileSync(join(import.meta.dir, "main.tsx"), "utf8");
const pick = main.slice(main.indexOf("const pickChat = "), main.indexOf("const openNotice = "));

test("a sidebar row over the map flies there; an open panel turns to it, a closed one stays closed", () => {
  expect(rowPick(true, false)).toEqual({ fly: true, panel: false, view: false });
  expect(rowPick(true, true)).toEqual({ fly: true, panel: true, view: false });
  expect(rowPick(false, false)).toEqual({ fly: false, panel: false, view: true });
});
test("a sidebar row never leaves the map, however often it is pressed", () => {
  expect(pick).toContain("rowPick(mapOpen, panelOn)");
  expect(pick.indexOf("nav.open")).toBeGreaterThan(pick.indexOf("if (!pick.view) return;"));
  expect(main).not.toContain("mapPicked");
});
