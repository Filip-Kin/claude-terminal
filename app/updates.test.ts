import { expect, test } from "bun:test";
import updates from "../public/updates.json";
import { compareVersions, unseenUpdate, type Update } from "./updates";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const u = (version: string, over: Partial<Update> = {}): Update => ({ version, items: [{ name: `n${version}`, text: "t" }], ...over });
const names = (x: ReturnType<typeof unseenUpdate>) => x?.items.map((i) => i.name);

test("everything since the version a person saw, newest first, then nothing", () => {
  const all = [u("2.8"), u("2.9"), u("2.10")];
  expect(unseenUpdate(all, "2.8", NOW)).toMatchObject({ version: "2.10" });
  expect(names(unseenUpdate(all, "2.8", NOW))).toEqual(["n2.10", "n2.9"]);
  expect(unseenUpdate(all, "2.10", NOW)).toBeNull();
  expect(unseenUpdate(all, "3.0", NOW)).toBeNull(); // a rollback does not announce again
});
test("a person who saw none gets the newest only", () => {
  expect(names(unseenUpdate([u("2.8"), u("2.9")], null, NOW))).toEqual(["n2.9"]);
});
test("a draft and an old entry are not shown, except in a preview", () => {
  const all = [u("2.8", { until: "2026-12-01T00:00:00Z" }), u("2.9", { draft: true })];
  expect(unseenUpdate(all, null, NOW)).toBeNull();
  expect(unseenUpdate(all, "0", NOW)).toBeNull();
  expect(names(unseenUpdate(all, "3.0", NOW, "2.9"))).toEqual(["n2.9"]);
});
test("the entries on file are complete and their versions go up", () => {
  updates.forEach((x, i) => { if (i) expect(compareVersions(x.version, updates[i - 1].version)).toBeGreaterThan(0); });
  for (const x of updates as Update[]) {
    expect(x.items.length > 0 && x.items.every((i) => i.name && i.text)).toBe(true);
    if (x.until) expect(Date.parse(x.until)).toBeGreaterThan(0);
  }
});
