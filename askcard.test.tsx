import { expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AskCard } from "./app/askcard";

const card = (answered?: string) => renderToStaticMarkup(<AskCard it={{ kind: "ask", askId: "a", question: "Restart now?", options: [{ label: "Yes" }, { label: "Wait" }], answered }} onAnswer={() => {}} />);
test("a reply typed in the composer shows on an options-only card", () => {
  expect(card("ask the others first")).toContain("ask the others first");
  expect(card("Yes")).toContain("chosen"); expect(card("Yes")).not.toContain("ask-answered");
  expect(card()).not.toContain("ask-answered"); expect(card("")).not.toContain("ask-answered");
});
