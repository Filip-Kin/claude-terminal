import { test, expect, afterAll } from "bun:test";
import { rmSync } from "fs";
import { join } from "path";

import { Database } from "bun:sqlite";
import { estimate } from "./claudeai-estimate.ts";
import { importUserFor, applyImport } from "./claudeai-import.ts";
import { tmpTracker } from "./tmpdirs";
const tmp = tmpTracker();
afterAll(tmp.clean);

const tokens = { abc123: { user: "brian", name: "Brian" } };
const now = new Date("2026-12-06T12:00:00Z");

test("token picks the user; wrong or missing token refused", () => {
  expect(importUserFor(tokens, "Bearer abc123")).toEqual({ user: "brian", name: "Brian" });
  expect(importUserFor(tokens, "Bearer nope")).toBeNull();
  expect(importUserFor(tokens, null)).toBeNull();
  expect(importUserFor(undefined, "Bearer abc123")).toBeNull();
});

test("estimate counts assistant text, thinking and tool input per UTC hour", () => {
  const est = estimate([{ chat_messages: [
    { sender: "human", created_at: "2026-12-01T10:05:00Z", content: [{ type: "text", text: "aaaa" }] },
    { sender: "assistant", created_at: "2026-12-01T10:06:00Z", content: [{ type: "text", text: "ab" }, { type: "thinking", thinking: "c" }, { type: "tool_use", input: { q: 1 } }] },
    { sender: "assistant", created_at: "2026-12-01T11:00:00Z", text: "xyz" },
  ] }, { chat_messages: [] }], (s) => s.length);
  expect(est.hours).toEqual({ "2026-12-01T10": 2 + 1 + JSON.stringify({ q: 1 }).length + 2 /* two joins */, "2026-12-01T11": 3 });
  expect(est.conversations).toBe(1);
});

test("import replaces the user's rows and rejects bad payloads", () => {
  const dir = tmp.dir("ct-import-");
  const dbPath = join(dir, "u.db");
  try {
    const who = { user: "brian", name: "Brian" };
    expect(applyImport(dbPath, who, { hours: { "2026-12-01T10": 100, "2026-12-01T11": 50 }, conversations: 2 }, now).status).toBe(200);
    expect(applyImport(dbPath, who, { hours: { "2026-12-02T10": 7 }, conversations: 1 }, now).body).toMatchObject({ output: 7, hours: 1 });
    expect(applyImport(dbPath, who, { hours: { "2027-01-01T00": 5 } }, now).status).toBe(400); // future hour
    expect(applyImport(dbPath, who, { hours: { "2026-12-01T10": 2e9 } }, now).status).toBe(400); // over ceiling
    expect(applyImport(dbPath, who, { hours: { "bad": 1 } }, now).status).toBe(400);
    const db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT peer, user, name, output FROM external_cum").all()).toEqual([{ peer: "claude.ai", user: "brian", name: "Brian", output: 7 }]);
    expect(db.query("SELECT count(*) AS n FROM external_hourly").get()).toEqual({ n: 1 });
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
