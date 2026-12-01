import { test, expect } from "bun:test";
import { hookBlockNotice, hookBlockedPrompt } from "./app-runner.ts";

test("a hook-blocked prompt becomes a one-line error", () => {
  const content = "UserPromptSubmit operation blocked by hook:\nFable ration spent · next at 03:00. Switch to Opus 5.5\n\nOriginal prompt: Hello?";
  expect(hookBlockNotice({ subtype: "informational", content })).toBe("Not sent: Fable ration spent · next at 03:00. Switch to Opus 5.5");
});

test("other system records are not errors", () => {
  expect(hookBlockNotice({ subtype: "informational", content: "Stop hook ran" })).toBeNull();
  expect(hookBlockNotice({ subtype: "api_error", content: "UserPromptSubmit operation blocked by hook:\nx" })).toBeNull();
});

test("the blocked message is recovered without the hidden directives", () => {
  const content = "UserPromptSubmit operation blocked by hook:\nRation spent · next at 03:00\n\nOriginal prompt: hello?\n\n<title-request>Before anything else</title-request>\n\n<turn-context>Local time is now</turn-context>";
  expect(hookBlockedPrompt({ subtype: "informational", content })).toBe("hello?");
  expect(hookBlockedPrompt({ subtype: "informational", content: "Stop hook ran" })).toBeNull();
  expect(hookBlockedPrompt({ subtype: "informational", content: "UserPromptSubmit operation blocked by hook:\nx" })).toBeNull();
});
