import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AssistantContent } from "./artifacts";
import { expect, test } from "bun:test";
import { fileDestination } from "./file-destination";

test("a page fragment stays out of the filename passed to the viewer", () => {
  expect(fileDestination("My%20Report.pdf#page=3", "~/notes/")).toEqual({
    path: "~/notes/My Report.pdf", fragment: "#page=3",
  });
});
test("absolute links and tilde paths ignore the containing note directory", () => {
  expect(fileDestination("/work/one.md#heading", "/notes").path).toBe("/work/one.md");
  expect(fileDestination("~/slides.pdf", "/notes").path).toBe("~/slides.pdf");
});
test("hashes and percent signs inside names survive", () => {
  expect(fileDestination("A%23B.pdf").path).toBe("A#B.pdf");
  expect(fileDestination("a.b#c/100%.pdf").path).toBe("a.b#c/100%.pdf");
  expect(fileDestination("literal%2520name.md").path).toBe("literal%20name.md");
});

test("the inline link, card and download action agree on the filename and page", () => {
  const html = renderToStaticMarkup(createElement(AssistantContent, {
    text: "[Read](<My Report.pdf#page=3>)", convId: "chat123",
  }));
  expect(html.match(/path=My%20Report\.pdf#page=3/g)).toHaveLength(3);
  expect(html).toContain('data-local="My Report.pdf"');
  expect(html).toContain('download="My Report.pdf"');
});

test("remote PDF links and image embeds do not create download cards", () => {
  const html = renderToStaticMarkup(createElement(AssistantContent, {
    text: "[Read](https://example.org/report.pdf#page=3) ![Image](image.png)",
  }));
  expect(html).not.toContain("ct-file-card");
  expect(html).toContain('href="https://example.org/report.pdf#page=3"');
});
