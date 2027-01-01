// The composer beside the map lands on the open question.
import { expect, test } from "bun:test";
import { askScroll, openAskAt , answersAsk } from "./map-ask";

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

test("text typed before a question arrived is a message, also when begun again; a tap on the question makes an answer", () => {
  expect(answersAsk(100, 200, true, null)).toBe(false); // on the way when it came
  expect(answersAsk(300, 200, true, null)).toBe(false); // sent or cleared and typed anew, the question not tapped
  expect(answersAsk(400, 200, true, 350)).toBe(true);
  expect(answersAsk(1, 200, false, null)).toBe(false); // a draft brought back from storage
  expect(answersAsk(300, 200, false, null)).toBe(true);
});
