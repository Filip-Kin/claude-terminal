// A subagent as a chat of the panel: what a tap puts in focus, what Back and a reload keep, what the panel
// reads while it runs, and what its messages' menu holds.
import { test, expect } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chatFocus, opens, panelFocus, panelFor, parseSub, subFocus } from "./map-focus";
import { tapAction, tapStep } from "./map-tap";
import { createNav, type Entry } from "./nav";
import { statusLine, statusOf, takeBody } from "./sub-transcript";
import { MsgMenuItems } from "./msg-menu";

const object = { kind: "chat", label: "Lag hunt", inner: true, open: { chat: "parent-1", spawned: "sub:a1" } };
const id = subFocus("parent-1", "sub:a1");

test("a tap on a subagent puts it in focus, and the next opens the panel on it", () => {
  expect(chatFocus(object)).toBe(id);
  expect(parseSub(id)).toEqual({ chat: "parent-1", key: "sub:a1" });
  expect([parseSub("parent-1"), parseSub(null)]).toEqual([null, null]);
  const first = tapStep(null, "sub:parent-1:a1", "object", object), next = tapStep(first.selected, first.selected, "object", object);
  expect(first.act).toBeNull();
  expect(next.act).toEqual(tapAction(object));
  expect(next.act).toMatchObject({ do: "panel", chat: "parent-1", sub: "sub:a1" });
  expect(panelFocus(panelFor(id))).toBe(id);
  expect(panelFor("parent-1")).toEqual({ chat: "parent-1" });
});

test("the focus names one object: the subagent's, not its parent's or a sibling's", () => {
  const all = [{ chat: "parent-1" }, object.open, { chat: "parent-1", spawned: "sub:b2" }, { chat: "parent-1", artifact: "k" }];
  expect(all.map((o) => opens(id, o))).toEqual([false, true, false, false]);
  expect(all.map((o) => opens("parent-1", o))).toEqual([true, false, false, false]);
});

function browser() {
  const log: ({ ct: Entry } | null)[] = [null];
  let at = 0;
  return {
    get state() { return log[at]; },
    pushState(s: { ct: Entry }) { log.splice(++at, log.length, s); }, replaceState(s: { ct: Entry }) { log[at] = s; },
    back() { at--; },
  };
}
test("parent link, another subagent, Back: the panel steps back through them, and a reload keeps the subagent", () => {
  const h = browser(), nav = createNav(h), other = subFocus("parent-1", "sub:b2");
  nav.start(null, "/app");
  nav.focus("parent-1"); nav.panel({ chat: "parent-1" });
  nav.focus(id);
  expect(nav.current()).toEqual({ chat: null, focus: id, panel: { sub: id } });
  nav.focus("parent-1"); nav.focus(other);
  h.back();
  expect(nav.current()?.panel).toEqual({ chat: "parent-1" });
  h.back();
  expect(nav.current()?.panel).toEqual({ sub: id });
  expect(createNav(h).current()?.panel).toEqual({ sub: id });
});

test("the model line moves with the file: it is kept apart and asked for again", () => {
  const user = { t: "user" }, model = { t: "model", model: "claude-sonnet-5" };
  expect(takeBody({ events: [user, model], evTotal: 2 })).toEqual({ fresh: [user], model: "claude-sonnet-5", since: 1 });
  expect(takeBody({ events: [model], evTotal: 2 })).toEqual({ fresh: [], model: "claude-sonnet-5", since: 1 });
  expect(takeBody({ events: [user], evTotal: 1 })).toEqual({ fresh: [user], model: "", since: 1 });
});

test("the state line: running, ended with its time, the date too once the day is over", () => {
  const at = new Date(2027, 0, 1, 18, 42).getTime(), items = [
    { key: "sub:a", status: "running" }, { key: "sub:b", status: "finished", endedAt: at }, { key: "sub:c", status: "unknown", endedAt: null, mtime: at },
    { key: "wf:wf_1", status: "running", mtime: at, workflow: { agents: [{ agentId: "x1", status: "finished" }] } },
  ];
  expect(statusOf({ items }, "sub:a")).toEqual({ state: "running" });
  expect(statusLine(statusOf({ items }, "sub:b")!, at)).toBe("Ended 18:42");
  expect(statusLine(statusOf({ items }, "sub:c")!, at + 86_400_000)).toBe("Ended 01-01 18:42");
  expect(statusLine(statusOf({ items }, "wf:wf_1:x1")!, at)).toBe("Ended 18:42");
  expect(statusOf({ items }, "sub:gone")).toBeNull();
});

test("a subagent's message has copy and no edit, delete or reference", () => {
  const noop = () => {};
  const menu = (readOnly: boolean) => renderToStaticMarkup(React.createElement(MsgMenuItems, { readOnly, code: "x", link: "https://a", onLink: noop, onOpenLink: noop, onCode: noop, onText: noop, onReference: noop, onEdit: noop, onDelete: noop }));
  for (const item of ["Copy link", "Open link", "Copy code", "Copy text"]) expect(menu(true)).toContain(item);
  for (const item of ["Copy reference", "Edit &amp; rerun", "Delete from here"]) {
    expect(menu(true)).not.toContain(item);
    expect(menu(false)).toContain(item);
  }
});
