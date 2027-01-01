import { test, expect } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { attachedCount, draftKey, loadDraft, onDraft, saveDraft, setAttached } from "./composer-store";
import { MapComposer, panToSee, sheetBox } from "./map-composer";
import { Say, PanelOpen, SayContext, canSay, type SayHere } from "./map-say";
import { createNav } from "./nav";

const kept = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) },
  CSS: { escape: (s: string) => s },
});
const main = await Bun.file(new URL("./main.tsx", import.meta.url)).text();
const row = (chat: string) => renderToStaticMarkup(React.createElement(SayContext.Provider, { value: {} as SayHere }, React.createElement(Say, { chat, id: chat, status: "idle", onSent: () => {} })));

test("the panel holds the chat view's own list and box, so a file goes out by the one send path", () => {
  const panel = main.slice(main.indexOf("<MapComposer"), main.indexOf("</MapComposer>"));
  expect(panel).toContain("{thread}");
  expect(panel).toContain("{composer}");
  expect(main.match(/onClick=\{doSend\}/g)).toHaveLength(1);
  expect(main).toContain("{!panelOn && composer}"); // one box on the page, never two
  expect(main).toContain('if (live.length) text = "Attached files:\\n"');
  const shell = renderToStaticMarkup(React.createElement(MapComposer, { title: "T", model: "Opus", chat: "c", onClose: () => {}, onFiles: () => {}, children: React.createElement("textarea") }));
  expect(shell).toContain('aria-label="Composer"');
  expect(shell).toContain('aria-label="Close"');
  expect(shell).toContain("<textarea");
});

test("text typed in a window's row is the chat's draft, which the panel opens with, and back", () => {
  const heard: string[] = [];
  const off = onDraft((key, text, by) => heard.push(`${key}|${text}|${by}`));
  saveDraft("c1", "look at this ", "map");
  expect(heard).toEqual(["ct-draft:c1|look at this |map"]);
  expect(kept.get(draftKey("c1"))).toBe("look at this "); // the chat view's key
  expect(main).toContain("setInput(loadDraft(p.chat))");
  saveDraft("c1", "look at this clip");
  expect(row("c1")).toContain('value="look at this clip"');
  saveDraft("c1", "one\ntwo");
  expect(row("c1")).toContain('value="one two"');
  saveDraft("c1", "");
  expect(loadDraft("c1")).toBe("");
  off();
});

test("the row has the panel's button, marked while files are attached; a subagent's window has neither", () => {
  expect(row("c2")).toContain('aria-label="Composer"');
  expect(row("c2")).not.toContain("has-dot");
  setAttached("c2", 2);
  expect(attachedCount("c2")).toBe(2);
  expect(row("c2")).toContain("has-dot");
  setAttached("c2", 0);
  expect(canSay({ kind: "chat", inner: true, open: { chat: "sub:x" } })).toBe(false); // no row, so nothing opens the panel or takes a drop
});

test("Back closes the panel first; another chat in it adds no entry", () => {
  const list: unknown[] = [null];
  let i = 0;
  const nav = createNav({
    get state() { return list[i]; },
    pushState(s: unknown) { list.splice(i + 1); list.push(s); i++; },
    replaceState(s: unknown) { list[i] = s; },
  });
  nav.start(null, "/app");
  nav.panel({ chat: "a" });
  nav.panel({ chat: "b" });
  expect(list).toHaveLength(2);
  expect(nav.current()).toEqual({ chat: null, focus: "b", panel: { chat: "b" }, opened: true });
  i = 0; // Back
  expect(nav.current()).toEqual({ chat: null });
  i = 1; // Forward
  nav.open("b");
  expect(nav.current()).toEqual({ chat: "b" });
  i = 1; // Back from the chat view: the map with its composer again
  expect(nav.current()?.panel).toEqual({ chat: "b" });
});

test("the sheet ends where the keyboard begins; a window is moved out from under it", () => {
  expect(sheetBox(844, { height: 844, offsetTop: 0 })).toEqual({ top: 236, height: 608, full: false });
  expect(sheetBox(844, { height: 472, offsetTop: 0 })).toEqual({ top: 0, height: 472, full: true });
  const box = { left: 8, top: 56, right: 382, bottom: 228 };
  expect(panToSee({ left: 40, top: 400, right: 300, bottom: 520 }, box)).toEqual({ x: 0, y: 292 });
  expect(panToSee({ left: 40, top: 80, right: 300, bottom: 200 }, box)).toEqual({ x: 0, y: 0 });
  expect(panToSee({ left: 40, top: 300, right: 300, bottom: 640 }, box)).toEqual({ x: 0, y: 244 }); // taller than the room: its top
});

test("with the panel open no window has a box, a Stop or an expand of its own; the draft is the chat's", () => {
  const say = (panel: boolean, status = "busy") => renderToStaticMarkup(React.createElement(PanelOpen.Provider, { value: panel }, React.createElement(SayContext.Provider, { value: {} as SayHere }, React.createElement(Say, { chat: "c", id: "c", status, onSent: () => {} }))));
  expect(say(false)).toContain("<input");
  expect(say(false)).toContain("Stop");
  expect(say(true)).toBe("");
  expect(say(true, "idle")).toBe("");
});
