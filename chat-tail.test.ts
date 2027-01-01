import { test, expect } from "bun:test";
import { tailLines, tailRows } from "./chat-tail";
import type { AppEvent } from "./app-runner";

const log: AppEvent[] = [
  { t: "user", text: "fix the war bot\nsecond line\n\n<turn-context>now</turn-context>" },
  { t: "status", phase: "thinking", since: 1 },
  { t: "thinking_delta", text: "The bot ", bid: "m:0" },
  { t: "thinking_delta", text: "taps twice.", bid: "m:0" },
  { t: "thinking", text: "The bot taps twice.", bid: "m:0" }, // the finished block replaces its deltas
  { t: "tool_start", id: "1", name: "Bash" },
  { t: "tool_use", id: "1", name: "Bash", input: { command: "cd /p/coc-bot &&\n  grep -n tap attack.py " + "x".repeat(100) } },
  { t: "tool_use", id: "2", name: "Read", input: { file_path: "/p/coc-bot/attack.py" } },
  { t: "tool_result", id: "2", content: "never shown", isError: false },
  { t: "tool_start", id: "3", name: "Grep" },
  { t: "text_delta", text: "a".repeat(200), bid: "m:1" },
  { t: "text_delta", text: " END", bid: "m:1" },
  { t: "notice", kind: "info", text: "From chat \"lead\": status?" },
];

test("one line per block, newest last", () => {
  const lines = tailLines(log, 12);
  expect(lines).toEqual(["fix the war bot", "The bot taps twice.", "Bash 1 · Read 1 · Grep 1", "…" + "a".repeat(139), "END", "From chat \"lead\": status?"]);
  expect(tailRows(log, 12).ops).toEqual(["", "think", "tool", "", "", ""]);
  expect(lines.every((l) => l.length <= 140)).toBe(true);
});

test("only the last n", () => {
  expect(tailLines(log, 2)).toEqual(tailLines(log, 12).slice(-2));
  expect(tailLines([], 5)).toEqual([]);
});

test("thinking, five tool calls and a reply: the thought, one line of counts, the reply", () => {
  const call = (id: string, name: string): AppEvent => ({ t: "tool_use", id, name, input: { command: "ls" } });
  const thought = "The attack misses because the second finger lands early. " + "I will check the timing in the log. ".repeat(5);
  const rows = tailRows([
    { t: "thinking", text: thought + "\nThen fix it.", bid: "m:0" },
    call("1", "Bash"), call("2", "Read"), call("3", "Bash"), call("4", "mcp__chats__message_chat"), call("5", "Bash"),
    { t: "thinking", text: "", bid: "m:6" }, // redacted: no words
    { t: "text", text: "Fixed the delay.\n```ts\nconst x = 1;\n```\nTests pass.", bid: "m:7" },
  ], 12);
  expect(rows.ops).toEqual(["think", "think", "think", "tool", "", ""]);
  expect(rows.lines.slice(2)).toEqual(["Then fix it.", "Bash 3 · Read 1 · message_chat 1", "Fixed the delay.", "Tests pass."]);
  expect(rows.lines[2]).toBe("Then fix it.");
  expect(rows.lines.slice(0, 2).join(" ")).toBe(thought.trim());
});

test("a received quote is one marked line; harness rows and settled task starts are not shown", () => {
  const at = Date.UTC(2026, 11, 31, 14, 5);
  const rows = tailRows([
    { t: "notice", kind: "task", text: "build", status: "started" },
    { t: "notice", kind: "info", text: "Automated: <task-notification>", full: "<task-notification>\n<task-id>a</task-id>" },
    { t: "notice", kind: "info", text: "<task-notification>" },
    { t: "notice", kind: "task", text: "Background command \"build\" completed (exit code 0)", status: "completed" },
    { t: "notice", kind: "skill", text: "review" },
    { t: "notice", kind: "info", text: "From chat \"lead\": go", quotes: [{ user: "filip", words: "ship it", at, chat: "lead" }] },
  ], 12, "UTC");
  expect(rows.lines).toEqual(["Background command \"build\" completed (exit code 0)", "Loaded skill review", "Quote · filip 14:05", "From chat \"lead\": go"]);
  expect(rows.ops).toEqual(["", "", "quote", ""]);
});
