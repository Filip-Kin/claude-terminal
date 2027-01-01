import { test, expect } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { canSay, sendOutcome, Say, SayContext, type SayHere } from "./map-say";

const main = await Bun.file(new URL("./main.tsx", import.meta.url)).text();
const map = await Bun.file(new URL("./chatmap.tsx", import.meta.url)).text();

test("a window sends by the chat view's own path, into the chat it belongs to", () => {
  const say = main.slice(main.indexOf("const mapSay"), main.indexOf("const modelLabel"));
  expect(say).toContain("submitText(text, { store: s })");
  expect(say).not.toContain("api.send");
  expect(say).not.toContain("api.start");
  expect(say).toContain("api.interrupt(chat)");
});

test("what came of a send: taken, queued, or the real reason", () => {
  expect(sendOutcome("c", "delivered", undefined)).toEqual({ ok: true, queued: false });
  expect(sendOutcome(null, "queued", undefined)).toEqual({ ok: true, queued: true });
  expect(sendOutcome(null, null, { kind: "assistant", text: "\n\n_This chat runs in a terminal tab._" })).toEqual({ error: "This chat runs in a terminal tab." });
  expect(sendOutcome(null, null, { kind: "ration", text: "Limit reached" })).toEqual({ error: "Limit reached" });
  expect(sendOutcome(null, null, { kind: "user", text: "hi" })).toEqual({ error: "not sent" });
});

test("while the row has the focus the map takes none of its keys, and still zooms under the wheel", () => {
  expect(map).not.toContain("if (typing.current) return; // a zoom would close");
  expect(map).toContain('el.closest("button, .cm-say")');
  const row = (status: string) => renderToStaticMarkup(React.createElement(SayContext.Provider, { value: {} as SayHere }, React.createElement(Say, { chat: "c", id: "c", status, onSent: () => {} })));
  expect(row("idle")).toContain('placeholder="Message"');
  expect(row("idle")).not.toContain("Stop");
  expect(row("busy")).toContain(">Stop<");
  expect(row("waiting")).not.toContain("<input");
});

test("a chat a person can write to has the row; a subagent inside one and a finished one have none", () => {
  expect(canSay({ kind: "chat", open: { chat: "x" } })).toBe(true);
  expect(canSay({ kind: "chat", inner: true, open: { chat: "x" } })).toBe(false);
  expect(canSay({ kind: "chat", open: { chat: "x" }, dim: true })).toBe(false);
  expect(canSay({ kind: "past-chat", open: { chat: "x" } })).toBe(false);
});
