import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newState, readAppended, transcriptLines } from "./transcript-lines";

let dir = "", p = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tl-")); p = join(dir, "c.jsonl"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const row = (i: number, extra: object = {}) => JSON.stringify({ i, ...extra });
const ids = async () => (await transcriptLines(p)).lines.map((l) => JSON.parse(l).i);

test("only appended bytes are read the second time", async () => {
  writeFileSync(p, [0, 1, 2].map((i) => row(i)).join("\n") + "\n");
  const st = newState(), seen: string[] = [];
  await readAppended(p, st, (l) => seen.push(l), () => { throw new Error("reset"); });
  appendFileSync(p, row(3) + "\n");
  const more: string[] = [];
  await readAppended(p, st, (l) => more.push(l), () => { throw new Error("reset"); });
  expect(seen.length).toBe(3);
  expect(more).toEqual([row(3)]);
});

test("image data is dropped, text around it stays, a line larger than one step is whole", async () => {
  const data = "QUJD".repeat(1_500_000);
  writeFileSync(p, row(0, { source: { type: "base64", media_type: "image/png", data }, text: "żółw" }) + "\n" + row(1) + "\n");
  const { lines, chars } = await transcriptLines(p);
  expect(JSON.parse(lines[0])).toEqual({ i: 0, source: { type: "base64", media_type: "image/png", data: "" }, text: "żółw" });
  expect(lines.length).toBe(2);
  expect(chars).toBeLessThan(300);
});

test("a half written last line comes once, and whole when it is finished", async () => {
  writeFileSync(p, row(0) + "\n" + '{"i":');
  expect((await transcriptLines(p)).lines).toEqual([row(0), '{"i":']);
  appendFileSync(p, "1}\n");
  expect(await ids()).toEqual([0, 1]);
});

test("a cut, a replaced and a rewritten file start over", async () => {
  writeFileSync(p, [0, 1, 2].map((i) => row(i)).join("\n") + "\n");
  expect(await ids()).toEqual([0, 1, 2]);
  truncateSync(p, row(0).length + 1);
  expect(await ids()).toEqual([0]);
  appendFileSync(p, row(7) + "\n" + row(8) + "\n" + row(9) + "\n");
  expect(await ids()).toEqual([0, 7, 8, 9]);
  writeFileSync(p, [5, 6, 5, 6, 5].map((i) => row(i)).join("\n") + "\n");
  expect(await ids()).toEqual([5, 6, 5, 6, 5]);
});

test("many readers at once get the same lines", async () => {
  writeFileSync(p, Array.from({ length: 5000 }, (_, i) => row(i, { t: "x".repeat(900) })).join("\n") + "\n");
  const all = await Promise.all(Array.from({ length: 8 }, () => transcriptLines(p)));
  for (const a of all) expect(a.lines.length).toBe(5000);
});
