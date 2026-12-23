// A device that catches up with ?since= must end with exactly the events a full load gives.
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { cursorOf, eventsAfter } from "./chat-cursor";
import { Conversation, replayTranscript } from "./app-runner";

let n = 0;
const at = (s: number) => new Date(1.79e12 + s * 1000).toISOString();
const user = (text: string, s: number) => JSON.stringify({ type: "user", uuid: `u${++n}`, timestamp: at(s), origin: { kind: "human" }, message: { role: "user", content: text } });
const reply = (text: string, s: number) => JSON.stringify({ type: "assistant", uuid: `a${++n}`, timestamp: at(s), message: { id: `m${n}`, model: "claude-opus-5-6", content: [{ type: "text", text }] } });
const retry = (s: number) => JSON.stringify({ type: "system", subtype: "api_error", uuid: `r${++n}`, timestamp: at(s), error: { formatted: "529" } });
const dir = mkdtempSync(join(tmpdir(), "ct-cursor-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const parse = async (lines: string[]) => { const f = join(dir, `${++n}.jsonl`); writeFileSync(f, lines.join("\n") + "\n"); return (await replayTranscript(f)) as any[]; };
const real = (e: any[]) => e.filter((x) => x.t !== "model");

test("every cut point of a growing chat gives the full chat, the next message included", async () => {
  const lines = [user("q1", 1), reply("a1", 2), user("q2", 3), reply("a2", 4), user("q3", 5), reply("a3", 6)];
  const full = await parse(lines);
  for (let k = 1; k < lines.length; k++) {
    const had = await parse(lines.slice(0, k));
    const tail = eventsAfter(full, cursorOf(had));
    expect(tail).not.toBeNull();
    expect([...real(had), ...real(tail!)]).toEqual(real(full));
  }
  expect(eventsAfter(full, cursorOf(full))).toEqual([]);
});

test("history cut and grown again on another device is answered in full", async () => {
  const head = [user("q1", 1), reply("a1", 2)];
  const cur = cursorOf(await parse([...head, user("q2", 3), reply("a2", 4)]));
  expect(eventsAfter(await parse([...head, user("new", 5), reply("n", 6), user("new2", 7), reply("n2", 8)]), cur)).toBeNull();
});

test("a retry row written late that moves earlier events is answered in full", async () => {
  const lines = [user("q1", 1), reply("a1", 2), user("q2", 3), reply("a2", 9)];
  const cur = cursorOf(await parse(lines));
  expect(eventsAfter(await parse([...lines, retry(4), user("q3", 10)]), cur)).toBeNull();
});

test("no cursor, a bare count from an older page and a cursor past the end are answered in full", async () => {
  const e = await parse([user("q1", 1), reply("a1", 2)]);
  for (const c of [null, "", "3", "0", "99.abc", "1.wrong"]) expect(eventsAfter(e, c)).toBeNull();
});

test("a client further behind than the live log reaches is told so", () => {
  const c = new Conversation("t-gap", { cwd: "/tmp" } as any);
  for (let i = 0; i < 6000; i++) (c as any).emit({ t: "text_delta", text: "x", bid: "m:0" });
  expect(c.lostSince(10)).toBe(true);
  expect(c.lostSince(998)).toBe(true);
  expect(c.lostSince(999)).toBe(false); // the log starts at 1000
});
