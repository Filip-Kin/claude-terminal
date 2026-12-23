import { test, expect, afterAll } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountRouter, userTranscripts } from "./transcripts.ts";
import { tmpTracker } from "./tmpdirs";
const tmp = tmpTracker();
afterAll(tmp.clean);

function setup() {
  const root = tmp.dir("usage-events-");
  const dataDir = join(root, "projects"), guest = join(root, "guest");
  mkdirSync(join(dataDir, "p"), { recursive: true });
  mkdirSync(guest);
  writeFileSync(join(dataDir, "p", "a.jsonl"), "");
  writeFileSync(join(guest, "g.jsonl"), "");
  return { root, cfg: { owner: "own", dataDir, extraUsers: { guest: [guest] } } };
}

test("no usage-events dir: the file list is the transcripts alone", () => {
  const { root, cfg } = setup();
  expect(userTranscripts(cfg, "own")).toEqual([join(root, "projects/p/a.jsonl")]);
  expect(userTranscripts(cfg, "guest")).toEqual([join(root, "guest/g.jsonl")]);
});

test("usage-events files go to their own user only, *.jsonl only", () => {
  const { root, cfg } = setup();
  const dir = join(root, "usage-events/own");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "svc.jsonl"), "");
  writeFileSync(join(dir, "notes.txt"), "");
  expect(userTranscripts(cfg, "own")).toEqual([join(root, "projects/p/a.jsonl"), join(dir, "svc.jsonl")]);
  expect(userTranscripts(cfg, "guest")).toEqual([join(root, "guest/g.jsonl")]);
});

test("a usage event is billed to the subscription row while the box is on a work login", () => {
  const { root, cfg } = setup();
  const db = { query: () => ({ all: () => [{ since_ms: 1, email: "work@x" }], get: () => null, run: () => null }) };
  const route = accountRouter({ ...cfg, boxLogin: { file: "", billedEmail: "me@x" } }, db as never, root);
  const at = "2026-12-22T21:30:00Z";
  expect(route("own", join(root, "projects/p/a.jsonl"), at)).toBe("own_work");
  expect(route("own", join(root, "usage-events/own/svc.jsonl"), at)).toBe("own");
});
