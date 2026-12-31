import { test, expect, afterAll } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { typedStore } from "./app-typed";
import { tmpTracker } from "./tmpdirs";

const tmp = tmpTracker();
afterAll(tmp.clean);

const row = (content: string, origin?: object) => JSON.stringify({ type: "user", message: { role: "user", content }, ...(origin ? { origin } : {}) }) + "\n";
const setup = (text: string) => {
  const dir = tmp.dir("ct-typed-");
  const file = join(dir, "claude-app-typed.json"), path = join(dir, "chat-a.jsonl");
  writeFileSync(path, text);
  return { file, path };
};

test("a row a person typed: typed, and kept across a restart", async () => {
  const t = setup(row("brief") + row("hello", { kind: "human" }));
  const s = typedStore(t.file);
  await s.scan("chat-a", t.path);
  expect(s.has("chat-a")).toBe(true);
  expect(JSON.parse(readFileSync(t.file, "utf8"))).toEqual(["chat-a"]);
  expect(typedStore(t.file).has("chat-a")).toBe(true);
});

test("only a brief and a From chat row: not typed", async () => {
  const t = setup(row("brief") + row("From chat abc: done", { kind: "channel", server: "chats" }) + row('quoted "origin":{"kind":"human"}'));
  const s = typedStore(t.file);
  await s.scan("chat-a", t.path);
  expect(s.has("chat-a")).toBe(false);
});

test("a grown file is read from the old size only", async () => {
  const first = row("brief " + "x".repeat(1000));
  const t = setup(first);
  const s = typedStore(t.file);
  await s.scan("chat-a", t.path);
  // A match written into the bytes already read (same file) is not seen again.
  const mark = row("old", { kind: "human" });
  writeFileSync(t.path, mark + first.slice(mark.length));
  appendFileSync(t.path, row("From chat abc: next"));
  await s.scan("chat-a", t.path);
  expect(s.has("chat-a")).toBe(false);
  appendFileSync(t.path, row("hello", { kind: "human" }));
  await s.scan("chat-a", t.path);
  expect(s.has("chat-a")).toBe(true);
});

test("a mark across two read steps, and across two scans, is found", async () => {
  const mark = '"origin":{"kind":"human"}';
  const t = setup("x".repeat(2 * 1048576 - 10) + mark + "\n");
  const s = typedStore(t.file);
  await s.scan("chat-a", t.path);
  expect(s.has("chat-a")).toBe(true);
  writeFileSync(t.path, "brief\n" + mark.slice(0, 10));
  await s.scan("chat-b", t.path);
  expect(s.has("chat-b")).toBe(false);
  appendFileSync(t.path, mark.slice(10) + "\n");
  await s.scan("chat-b", t.path);
  expect(s.has("chat-b")).toBe(true);
});
