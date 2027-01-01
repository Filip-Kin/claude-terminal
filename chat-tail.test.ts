import { test, expect } from "bun:test";
import { tailLines } from "./chat-tail";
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
  expect(lines[0]).toBe("fix the war bot");
  expect(lines[1]).toBe("…The bot taps twice.");
  expect(lines[2].startsWith("Bash cd /p/coc-bot && grep -n tap attack.py xx")).toBe(true);
  expect(lines[2].length).toBe("Bash ".length + 60);
  expect(lines.slice(3, 5)).toEqual(["Read /p/coc-bot/attack.py", "Grep"]);
  expect(lines[5]).toBe("…" + "a".repeat(135) + " END"); // the newest words of a reply
  expect(lines[6]).toBe("From chat \"lead\": status?");
  expect(lines.every((l) => l.length <= 140)).toBe(true);
});

test("only the last n", () => {
  expect(tailLines(log, 2)).toEqual(tailLines(log, 12).slice(-2));
  expect(tailLines([], 5)).toEqual([]);
});
