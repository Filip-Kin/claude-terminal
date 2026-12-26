import { expect, test } from "bun:test";
import updates from "../public/updates.json";
import { unseenUpdate, type Update } from "./updates";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const u = (version: number, over: Partial<Update> = {}): Update => ({ version, items: [{ name: `n${version}`, text: "t" }], ...over });
const names = (x: ReturnType<typeof unseenUpdate>) => x?.items.map((i) => i.name);

test("everything since the version a person saw, newest first, then nothing", () => {
  const all = [u(1), u(2), u(3)];
  expect(unseenUpdate(all, 1, NOW)).toMatchObject({ version: 3 });
  expect(names(unseenUpdate(all, 1, NOW))).toEqual(["n3", "n2"]);
  expect(unseenUpdate(all, 3, NOW)).toBeNull();
  expect(unseenUpdate(all, 9, NOW)).toBeNull(); // a rollback does not announce again
});
test("a person who saw none gets the newest only", () => {
  expect(names(unseenUpdate([u(1), u(2)], null, NOW))).toEqual(["n2"]);
});
test("a draft and an old entry are not shown, except in a preview", () => {
  const all = [u(1, { until: "2026-12-01T00:00:00Z" }), u(2, { draft: true })];
  expect(unseenUpdate(all, null, NOW)).toBeNull();
  expect(unseenUpdate(all, 0, NOW)).toBeNull();
  expect(names(unseenUpdate(all, 5, NOW, 2))).toEqual(["n2"]);
});
test("the entries on file are complete and their versions go up by one", () => {
  expect(updates.map((x) => x.version)).toEqual(updates.map((_, i) => i + 1));
  for (const x of updates as Update[]) {
    expect(x.items.length > 0 && x.items.every((i) => i.name && i.text)).toBe(true);
    if (x.until) expect(Date.parse(x.until)).toBeGreaterThan(0);
  }
});
