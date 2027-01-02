import { test, expect } from "bun:test";
import { found, holdFocus, keyAct, rank, recentPast, reveal, clearRevealed, getRevealed, readSources, sources, withHits, withNamed, searchNames, MOST, type Found, type Press } from "./launcher.ts";
import type { MapData, MapObject } from "./map-model";

const press = (key: string, over: Partial<Press> = {}): Press => ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...over });
const ctrlF = press("f", { ctrlKey: true });

test("Ctrl+F opens; a second one goes on to the browser", () => {
  expect(keyAct(ctrlF, false, false)).toBe("open");
  expect(keyAct(ctrlF, true, false)).toBe("pass");
  expect(keyAct(press("f", { metaKey: true }), false, true)).toBe("open");
  expect(keyAct(ctrlF, false, true)).toBe(null); // on a Mac Ctrl+F moves the caret
  expect(keyAct(press("f", { ctrlKey: true, shiftKey: true }), false, false)).toBe(null);
  expect(keyAct(ctrlF, false, false, true)).toBe(null); // a terminal keeps it
});
test("the keys of the open launcher", () => {
  expect(["Escape", "ArrowUp", "ArrowDown", "Enter", "Tab", "a"].map((k) => keyAct(press(k), true, false))).toEqual(["close", "up", "down", "go", "hold", null]);
  expect(keyAct(press("Escape"), false, false)).toBe(null);
  expect(keyAct(press("Enter", { isComposing: true }), true, false)).toBe(null);
});
test("closing gives the keys and the caret back", () => {
  const did: unknown[] = [];
  const box = { selectionStart: 3, selectionEnd: 5, isConnected: true, focus: () => did.push("focus"), setSelectionRange: (a: number, b: number) => did.push([a, b]) };
  const back = holdFocus(box);
  box.selectionStart = 0;
  back();
  expect(did).toEqual(["focus", [3, 5]]);
  holdFocus(null)();
});

const o = (id: string, kind: string, over: Partial<MapObject> = {}): MapObject => ({ id, kind, label: id, weight: 0, group: "project:coc", ...over });
const map: MapData = { links: [], events: [], now: 0, objects: [
  o("project:coc", "project", { label: "coc-bot", group: undefined }),
  o("c1", "chat", { label: "Jelly run", status: "busy", open: { chat: "c1" }, at: 10 }),
  o("p1", "past-chat", { label: "Jelly sizes", open: { chat: "p1" }, at: 50 }),
  o("p2", "past-chat", { label: "Old jelly notes", open: { chat: "p2" }, at: 90 }),
  o("p3", "past-chat", { label: "Jam", open: { chat: "p3" }, at: 5 }),
  o("sub:c1:x", "chat", { label: "Helper", inner: true, status: "busy", open: { chat: "c1", spawned: "sub:x" } }),
  o("branch:coc:main", "branch", { label: "main", sub: "Default", at: 1 }),
  o("past:coc", "past-stack", { label: "Past chats", items: [{ id: "p4", label: "J e l l y spread out", at: 99, open: { chat: "p4" } }] }),
  o("branches:coc", "branch-stack", { label: "Branches", items: [{ id: "branch:coc:jelly", label: "jelly", at: 2, sub: "Worktree" }] }),
] };
const chats = [{ id: "p1", title: "Jelly sizes", name: "x", provider: "claude", mtime: 50 }, { id: "z", title: "Zebra", name: "y", provider: "claude", mtime: 200 }];
const all = found(map, new Map(), chats);

test("every source once", () => {
  expect(all.map((f) => `${f.what} ${f.label}`).sort()).toEqual(["branch jelly", "branch main", "chat Jelly run", "past J e l l y spread out", "past Jam", "past Jelly sizes", "past Old jelly notes", "past Zebra", "project coc-bot", "subagent Helper"].sort());
  expect(all.find((f) => f.label === "jelly")!.row).toBe("branches:coc\tbranch:coc:jelly");
});
test("prefix first, live before past, recent before old, loose matches last", () => {
  expect(rank(all, "jelly").map((f) => f.label)).toEqual(["Jelly run", "jelly", "Jelly sizes", "Old jelly notes", "J e l l y spread out"]);
  expect(rank(all, "jly")[0].label).toBe("Jelly run"); // a subsequence
  expect(rank(all, "coc")[0].label).toBe("coc-bot");
  expect(rank(found({ ...map, objects: [...map.objects, o("c9", "chat", { label: "coc-bot cleanup", status: "busy", open: { chat: "c9" } })] }, new Map(), []), "coc-bot")[0].label).toBe("coc-bot"); // the name itself before what starts with it
  expect(rank(all, "coc jam").map((f) => f.label)).toEqual(["Jam"]); // project and name
  expect(rank(all, "qqq")).toEqual([]);
});
test("a live chat that starts with the text beats what is gone and has exactly that name; a live one with it stays first", () => {
  const objects = [...map.objects, o("p9", "past-chat", { label: "deploy", open: { chat: "p9" } }), o("branch:coc:deploy", "branch", { label: "deploy" }), o("c9", "chat", { label: "deploy notes", status: "busy", open: { chat: "c9" } })];
  const names = (list: typeof objects) => rank(found({ ...map, objects: list }, new Map(), []), "deploy").map((f) => `${f.what} ${f.label}`);
  expect(names(objects)[0]).toBe("chat deploy notes");
  expect(names([...objects, o("c8", "chat", { label: "deploy", status: "busy", open: { chat: "c8" } })]).slice(0, 2)).toEqual(["chat deploy", "chat deploy notes"]);
});
test("a subagent the server let go is still found", () => {
  const gone = new Map([["sub:c1:y", o("sub:c1:y", "chat", { label: "Done helper", inner: true, status: "off", open: { chat: "c1", spawned: "sub:y" } })]]);
  expect(rank(found(map, new Map(), [], gone), "done helper")[0]).toMatchObject({ what: "subagent", agent: "sub:y" });
});
test("nothing typed: the eight newest past chats", () => {
  expect(recentPast(all).map((f) => f.label)).toEqual(["Zebra", "J e l l y spread out", "Old jelly notes", "Jelly sizes", "Jam"]);
  const many = found(null, new Map(), Array.from({ length: 20 }, (_, i) => ({ id: "n" + i, title: "t" + i, name: "n", provider: "claude", mtime: i })));
  expect(recentPast(many).map((f) => f.label)).toEqual(["t19", "t18", "t17", "t16", "t15", "t14", "t13", "t12"]);
});
test("message matches go under the names, each chat once", () => {
  const out = withHits(rank(all, "jam"), all, [{ sessionId: "p3", title: "Jam", mtime: 5 }, { sessionId: "p1", title: "Jelly sizes", snippet: "the  jam\njar", mtime: 50 }]);
  expect(out.map((f) => [f.label, f.note])).toEqual([["Jam", undefined], ["Jelly sizes", "the jam jar"]]);
});
test("what was brought back is kept until it is cleared", () => {
  reveal(map.objects[6]);
  expect([...getRevealed().keys()]).toEqual(["branch:coc:main"]);
  clearRevealed();
  expect(getRevealed().size).toBe(0);
});
test("the sources are the map and every stack's whole list", async () => {
  const asked: string[] = [];
  await readSources(async (url) => { asked.push(url); return { ok: true, status: 200, json: async () => (url.endsWith("chat-map") ? map : { items: [] }) }; });
  expect(asked.length).toBe(3);
  expect(sources.lists.get("past:coc")).toEqual([]);
});

// #region the server's search by name
const answer = (status: number, body: unknown = {}) => async () => ({ ok: status === 200, status, json: async () => body });

test("a server row is added under what the page found, once", () => {
  const data = { objects: [{ id: "project:a", kind: "project", label: "Alpha", weight: 1 }], links: [], events: [], now: 0 } as unknown as MapData;
  const mine: Found = { key: "branch:branch:a:fix", what: "branch", icon: "x", label: "fix", project: "Alpha", live: false, id: "branch:a:fix" };
  const rows = withNamed([mine], [mine], [
    { id: "branch:a:fix", kind: "branch", label: "fix", group: "project:a", at: 5 },
    { id: "branch:a:fix-old", kind: "branch", label: "fix-old", group: "project:a", at: 4 },
    { id: "0000-past", kind: "past-chat", label: "fix the pump", group: "", at: 3 },
  ], data);
  expect(rows.map((r) => r.label)).toEqual(["fix", "fix-old", "fix the pump"]);
  expect(rows[1]).toMatchObject({ project: "Alpha", what: "branch", object: { id: "branch:a:fix-old", group: "project:a" } });
  expect(rows[2]).toMatchObject({ what: "past", chat: "0000-past" });
});

test("server rows keep their room among many of the page's own", () => {
  const many = Array.from({ length: MOST }, (_, i): Found => ({ key: "card:" + i, what: "card", icon: "x", label: "c" + i, project: "", live: false, id: String(i) }));
  const rows = withNamed(many, many, [{ id: "0000-past", kind: "past-chat", label: "c", group: "", at: 1 }], null);
  expect(rows).toHaveLength(MOST);
  expect(rows.at(-1)!.chat).toBe("0000-past");
});

test("a server without the route is asked once and gives no rows", async () => {
  await expect(searchNames("x", answer(500))).rejects.toThrow("HTTP 500");
  expect(await searchNames("x", answer(200, { results: [{ id: "1" }] }))).toHaveLength(1);
  expect(await searchNames("x", answer(404))).toEqual([]);
  expect(await searchNames("x", async () => { throw new Error("asked again"); })).toEqual([]);
});
// #endregion
