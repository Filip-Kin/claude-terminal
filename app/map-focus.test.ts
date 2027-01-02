import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { chatFocus, intoList, mayScrollList } from "./map-focus";
import { createNav, type Entry } from "./nav";

const src = (f: string) => readFileSync(join(import.meta.dir, f), "utf8");
const map = src("chatmap.tsx"), main = src("main.tsx");
function browser() {
  const log: ({ ct: Entry } | null)[] = [null]; let at = 0;
  return {
    get state() { return log[at]; }, get length() { return log.length; },
    pushState(s: { ct: Entry }) { log.splice(++at, log.length, s); }, replaceState(s: { ct: Entry }) { log[at] = s; },
    back() { at--; },
  };
}

test("a chat object or a stack's row is the focus; a project, a machine, a note or a subagent is none", () => {
  const chat = { kind: "chat", open: { chat: "a" } };
  expect(chatFocus(chat)).toBe("a");
  expect(chatFocus(undefined, { open: { chat: "old" } })).toBe("old");
  expect([chatFocus(undefined), chatFocus({ kind: "project" }), chatFocus({ kind: "machine" }), chatFocus({ ...chat, inner: true }), chatFocus(undefined, {})]).toEqual([null, null, null, null, null]);
});

test("the five ways in all go through the one selection, which tells the sidebar and the panel", () => {
  expect(map).toContain("tell.current(id, row, byPerson)");
  expect(map).toContain("const step = tapStep(picked.current, id, what, o);"); // a window or a dot
  expect(map).toContain('if (want === "ready") { const done'); // the Waiting or Done jump, which ends in select(id)
  expect(map).toContain("else if (o.group) { zoomTo(o.group, o.id); select(o.id, null, !want.quiet); }"); // a sidebar row
  expect(map.slice(map.indexOf("const along = "), map.indexOf("const openObject = "))).toContain("select(o.id);"); // a wire
  expect(main).toContain("const openNotice = (id: string) => { setMapSpawned(null); pickChat(id);"); // a toast
  expect(main).toContain("onFocus={focusChat}");
  expect(main).toContain("showPanel({ chat })"); // an open panel turns to it at once
  expect(main).toContain('(c.sessionId === focused ? " active" : "")');
});

test("Enter on a selection asks the map as it is now, not as it was when the key listener was set", () => {
  const enter = map.slice(map.indexOf("const onEnter = "), map.indexOf("window.addEventListener(\"keydown\", onKey);", map.indexOf("const onEnter = ")));
  expect(enter).toContain("tapRef.current(picked.current)");
  expect(enter).not.toContain("byId");
});

test("Back steps through what was picked; the panel turns with it and closes where it opened", () => {
  const h = browser(), nav = createNav(h);
  nav.start(null, "/app");
  nav.focus("a"); nav.panel({ chat: "a" }); nav.focus("b"); nav.focus("b"); nav.focus(null);
  expect(h.length).toBe(5);
  expect(nav.current()).toEqual({ chat: null, focus: null, panel: { chat: "b" } }); // nothing picked: the panel keeps its chat
  h.back();
  expect(nav.current()).toEqual({ chat: null, focus: "b", panel: { chat: "b" } });
  h.back();
  expect(nav.current()).toMatchObject({ focus: "a", panel: { chat: "a" }, opened: true });
  h.back();
  expect(nav.current()).toEqual({ chat: null, focus: "a" });
});

test("a jump along a wire is one step", () => {
  const h = browser(), nav = createNav(h), v = { x: 0, y: 0, k: 1 };
  nav.start(null, "/app"); nav.jump(v, { ...v, x: 5 }, "c"); nav.focus("c");
  expect([h.length, nav.current()!.focus]).toEqual([2, "c"]);
});

test("the list scrolls to an off-screen row only, and never while a box has the focus", () => {
  const list = { top: 100, bottom: 500 };
  expect([intoList({ top: 120, bottom: 150 }, list), intoList({ top: 40, bottom: 70 }, list), intoList({ top: 600, bottom: 630 }, list)]).toEqual([0, -60, 130]);
  expect([mayScrollList("TEXTAREA"), mayScrollList("INPUT"), mayScrollList("BODY"), mayScrollList(undefined)]).toEqual([false, false, true, true]);
});
