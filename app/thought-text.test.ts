import { expect, test } from "bun:test";
import { stripLeadingTitle, thoughtText } from "./thought-text";

test("a thought that opens with a title shows without it", () => {
  expect(thoughtText("<title>Analyzing formatting tags request</title>\n\nInitial reading.")).toBe("Initial reading.");
});
test("a title between paragraphs goes", () => {
  expect(thoughtText("One.\n\n<title>Two</title>\n\nThree.")).toBe("One.\n\nThree.");
});
test("a thought that is only a title is empty", () => {
  expect(thoughtText("<title>Only</title>\n\n\n\n")).toBe("");
});
test("a tag still streaming is hidden", () => {
  for (const part of ["<", "<tit", "<title>", "<title>Analyz", "<title>Done</", "<title>Done</title"])
    expect(thoughtText("Before.\n" + part)).toBe("Before.");
});
test("other angle brackets stay", () => {
  expect(thoughtText("a < b and <div>x</div>")).toBe("a < b and <div>x</div>");
});
test("Gemini chunks show one blank line between paragraphs", () => {
  expect(thoughtText("One.\n\n\n\nTwo.\n\n\n\n")).toBe("One.\n\nTwo.");
});
test("a Claude thought is unchanged", () => {
  const claude = "One.\n\n- a\n- b\n\nTwo.\n\n";
  expect(thoughtText(claude)).toBe(claude);
});
test("an answer loses only its opening title", () => {
  expect(stripLeadingTitle("<title>Chat name</title>\nHello")).toBe("Hello");
  const html = "Use this:\n```html\n<title>Page</title>\n```";
  expect(stripLeadingTitle(html)).toBe(html);
});
