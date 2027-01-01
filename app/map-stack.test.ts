import { test, expect } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { Items, keepsWheel } from "./chatmap";
import { ageOf, itemObject, tapAction } from "./map-tap";

const at = 1000, chat = { id: "a", label: "Old war plan", at, open: { chat: "c-1" } };

test("a row does what a tap on that single object does", () => {
  expect(tapAction(itemObject({ kind: "past-stack" }, chat))).toEqual(tapAction({ kind: "past-chat", label: chat.label, open: chat.open, at }));
  expect(tapAction(itemObject({ kind: "past-stack" }, chat))).toEqual({ do: "open", chat: "c-1", at });
  expect(tapAction(itemObject({ kind: "note-stack" }, { id: "n", label: "project_coc", sub: "Note" }))).toEqual({ do: "info", rows: [{ label: "project_coc", value: "Note" }] });
  for (const kind of ["branch-stack", "container-stack"]) expect(tapAction(itemObject({ kind }, { id: "x", label: "x" })).do).toBe("info");
  expect(tapAction(itemObject({ kind: "artifact-stack" }, { id: "y", label: "y", open: { chat: "c" } })).do).toBe("open"); // a stack this page does not know
});

test("the list shows rows with their age, at most fifty at first", () => {
  const items = Array.from({ length: 200 }, (_, i) => ({ id: "i" + i, label: "chat " + i }));
  const html = renderToStaticMarkup(React.createElement(Items, { stack: "s", items }));
  expect(html.match(/cm-row"/g)?.length).toBe(50);
  expect(html).toContain('data-tap="item:s\ti0"');
  expect([ageOf(0, 5 * 60_000), ageOf(0, 3 * 3_600_000), ageOf(0, 12 * 86_400_000), ageOf(undefined, 1)]).toEqual(["5m", "3h", "12d", ""]);
});

test("the wheel over a list that scrolls does not zoom the map", () => {
  const list = (scrollHeight: number) => ({ closest: (s: string) => (s === ".cm-items" ? { scrollHeight, clientHeight: 100 } : null) }) as unknown as Element;
  expect(keepsWheel({ ctrlKey: false, target: list(500) })).toBe(true);
  expect(keepsWheel({ ctrlKey: true, target: list(500) })).toBe(false); // a pinch
  expect(keepsWheel({ ctrlKey: false, target: list(100) })).toBe(false); // nothing to scroll
  expect(keepsWheel({ ctrlKey: false, target: { closest: () => null } as unknown as Element })).toBe(false);
});
