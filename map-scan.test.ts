import { test, expect, afterAll } from "bun:test";
import { appendFileSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import { chatScan, keep, madeIn, touched, touchesIn, PER_CHAT } from "./map-scan";

const tmp = tmpTracker();
afterAll(tmp.clean);

const reply = (text: string, at = "2026-12-31T10:00:00Z", extra: object = {}) => JSON.stringify({ type: "assistant", timestamp: at, message: { content: [{ type: "text", text }] }, ...extra });
const page = (title: string) => "Here:\n```html\n<title>" + title + "</title>\n```\n";

test("a finished fence of a reply is an artifact; code, an open fence, a user row and a subagent are not", () => {
  expect(madeIn(reply(page("Board"))).map((m) => [m.artifact.title, m.at])).toEqual([["Board", Date.parse("2026-12-31T10:00:00Z")]]);
  expect(madeIn(reply("```bash\nls\n```"))).toEqual([]);
  expect(madeIn(reply("```html\n<title>Half</title>"))).toEqual([]);
  expect(madeIn(JSON.stringify({ type: "user", message: { content: page("Mine") } }))).toEqual([]);
  expect(madeIn(reply(page("Sub"), undefined, { isSidechain: true }))).toEqual([]);
});

test("the newest are kept, one per body", () => {
  const many = Array.from({ length: PER_CHAT + 3 }, (_, i) => madeIn(reply(page("p" + i), new Date(i * 1000).toISOString()))[0]);
  const kept = keep(keep([], many), madeIn(reply(page("p8"), new Date(99_000).toISOString())));
  expect(kept.map((m) => m.artifact.title)).toEqual(["p8", "p7", "p6", "p5", "p4", "p3"]);
  expect(kept[0].at).toBe(99_000);
});

test("a later scan adds what was appended", async () => {
  const path = join(tmp.dir("ct-art-"), "t.jsonl");
  writeFileSync(path, reply(page("one")) + "\n");
  const store = chatScan();
  await store.scan("c", path);
  appendFileSync(path, reply(page("two"), "2026-12-31T11:00:00Z") + "\n");
  await store.scan("c", path);
  expect(store.list("c").map((m) => m.artifact.title)).toEqual(["two", "one"]);
});

test("the files a tool call touches, by what it does", () => {
  expect(touched("Edit", { file_path: "a.ts" }, "/r")).toEqual({ op: "write", path: "/r/a.ts" });
  expect(touched("Grep", { pattern: "x" }, "/r")).toEqual({ op: "read", path: "/r" });
  expect(touched("Bash", { command: "cd /w && git add -A && git commit -qm x" }, "/r")).toEqual({ op: "write", path: "/w" });
  expect(touched("Bash", { command: "git -C ../w commit -m x" }, "/r")).toEqual({ op: "write", path: "/w" });
  expect(touched("Bash", { command: "git log" }, "/r")).toBeNull();
  const line = JSON.stringify({ type: "assistant", timestamp: "2026-12-31T10:00:00Z", cwd: "/r", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/r/b" } }] } });
  expect(touchesIn(line)).toEqual([{ at: Date.parse("2026-12-31T10:00:00Z"), op: "read", path: "/r/b" }]);
});
