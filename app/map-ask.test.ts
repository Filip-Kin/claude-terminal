// The composer beside the map lands on the open question.
import { expect, test } from "bun:test";
import { askScroll, openAskAt } from "./map-ask";

test("the scroll target is the pending card, not the newest message", () => {
  const items = [{ kind: "ask", answered: "Yes" }, { kind: "user" }, { kind: "ask" }, { kind: "assistant" }, { kind: "tool" }];
  expect(openAskAt(items)).toBe(2);
  expect(openAskAt([{ kind: "ask", answered: "" }, { kind: "widget", result: {} }])).toBe(-1);
  expect(openAskAt([{ kind: "text" }, { kind: "widget" }])).toBe(1);
});

test("a card that fits is put in the middle, a taller one from its top", () => {
  const view = { top: 100, height: 500 };
  expect(askScroll(2000, { top: -300, height: 200 }, view)).toBe(2000 - 400 - 150);
  expect(askScroll(2000, { top: -300, height: 900 }, view)).toBe(2000 - 400 - 8);
});
