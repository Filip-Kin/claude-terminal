import { test, expect } from "bun:test";
import { parseAssistant } from "./artifacts";

const artifact = (text: string) => parseAssistant(text).flatMap((s) => (s.type === "artifact" ? [s.artifact] : []))[0];

test("an artifact whose fence has not closed is still being written, so it does not open", () => {
  expect(artifact("Here:\n```html\n<h1>Hi</h1>").writing).toBe(true);
  expect(artifact("```html\n<h1>Hi</h1>\n```\nDone").writing).toBeUndefined();
  expect(artifact("````html\n```\n<h1>Hi</h1>").writing).toBe(true); // a shorter fence inside closes nothing
});
