import { test, expect } from "bun:test";
import { ACTIVE_MS, AGENT_STAY_MS, BRANCH_CAP, archive, nudge, withAgents, type Agents, type Held } from "./map-archive";
import { clustersFor, layoutGraph, LAYOUT_ASPECT } from "./chatmap-layout";
import { unsent, withShared, type Shared } from "./map-shared";
import type { MapData, MapItem, MapLink, MapObject } from "./map-model";

const NOW = 1_800_000_000_000, OLD = NOW - ACTIVE_MS - 1, NEW = NOW - 1000;
const obj = (id: string, kind: string, over: Partial<MapObject> = {}): MapObject => ({ id, kind, label: id, weight: 0.1, ...(kind === "project" ? {} : { group: "project:a" }), ...over });
const hub = obj("project:a", "project");
const data = (objects: MapObject[], links: MapLink[] = []): MapData => ({ objects: [hub, ...objects], links, events: [], now: NOW });
const held = (over: Partial<Held> = {}): Held => ({ chats: new Set(), revealed: new Map(), asks: new Set(), stay: new Set(), ...over });
const ids = (d: MapData) => d.objects.map((o) => o.id).filter((id) => id !== "project:a");
const past = (id: string) => obj(id, "past-chat", { open: { chat: id }, at: NEW, status: "off" });
const chat = (id: string, status: MapObject["status"] = "idle") => obj(id, "chat", { status, open: { chat: id } });
const branch = (id: string, at = OLD, sub = "Branch") => obj(id, "branch", { at, sub });
const item = (id: string, at: number): MapItem => ({ id, label: id, at, sub: "Worktree" });
const stack = (items: MapItem[], total = items.length, id = "branches:a") => obj(id, "branch-stack", { sub: String(total), items });

test("past chats, closed chats and past stacks are not drawn, also where a live chat is wired to them", () => {
  const link = [{ from: "c", to: "p", kind: "parent" }, { from: "c", to: "q", kind: "parent" }];
  expect(ids(archive(data([chat("c"), past("p"), chat("q", "off"), obj("past:a", "past-stack", { sub: "3" })], link)))).toEqual(["c"]);
});
test("a closed chat stays while it is picked or open, revealed, unread or not to be taken now", () => {
  const d = data([past("p"), chat("q", "off")]);
  for (const over of [{ chats: new Set(["p"]) }, { asks: new Set(["p"]) }, { stay: new Set(["p"]) }, { revealed: new Map([["p", past("p")]]) }]) expect(ids(archive(d, held(over)))).toEqual(["p"]);
  expect(ids(archive(d, held({ asks: new Set(["q"]) })))).toEqual(["q"]);
});
const agent = (id: string, status: "busy" | "off", at = NOW - 1000) => obj(id, "chat", { inner: true, status, at, open: { chat: "c", spawned: "sub:" + id } });
test("a finished subagent of a live chat stays ten minutes", () => {
  const show = (parent: MapObject, at: number) => ids(archive(data([parent, agent("sub:c:x", "off", at)])));
  expect(show(chat("c"), NOW - AGENT_STAY_MS)).toEqual(["c", "sub:c:x"]);
  expect(show(chat("c"), NOW - AGENT_STAY_MS - 1)).toEqual(["c"]);
  expect(show(chat("c", "off"), NOW - 1000)).toEqual([]);
  expect(ids(archive(data([chat("c"), agent("sub:c:x", "off", 0)]), held({ chats: new Set(["c"]) })))).toEqual(["c"]); // its chat picked holds no subagent
  for (const id of ["sub:c:x", "sub|c|sub:sub:c:x"]) expect(ids(archive(data([chat("c"), agent("sub:c:x", "off", 0)]), held({ chats: new Set([id]) })))).toEqual(["c", "sub:c:x"]);
});
test("a finished subagent the server let go is still there, ended when it was last seen", () => {
  const seen: Agents = new Map();
  withAgents(data([chat("c"), agent("sub:c:x", "busy")]), seen);
  const later = { ...data([chat("c")]), now: NOW + 60_000 };
  const out = withAgents(later, seen);
  expect(ids(out)).toEqual(["c", "sub:c:x"]);
  expect(out.links).toContainEqual({ from: "c", to: "sub:c:x", kind: "parent" });
  expect(ids(archive(out))).toEqual(["c", "sub:c:x"]);
  expect(ids(archive({ ...out, now: NOW + AGENT_STAY_MS + 1 }))).toEqual(["c"]);
});
const on = (from: string, to: string): MapLink => ({ from, to, kind: "on" });
test("a branch is active while a live chat works in it or it changed in the last six hours", () => {
  const d = (c: MapObject[], links: MapLink[] = []) => data([...c, branch("old"), branch("new", NEW), branch("edge", NOW - ACTIVE_MS), branch("main", NEW, "Default")], links);
  expect(ids(archive(d([])))).toEqual(["new", "edge"]);
  expect(ids(archive(d([chat("c", "busy")], [on("c", "old"), on("c", "main")])))).toEqual(["c", "old", "new", "edge", "main"]);
  expect(ids(archive(d([chat("c", "off")], [on("c", "old")])))).toEqual(["new", "edge"]);
  expect(ids(archive(data([agent("sub:c:x", "busy"), branch("old")], [on("sub:c:x", "old")])))).toEqual(["sub:c:x", "old"]);
});
const many = (n: number, at = NEW) => Array.from({ length: n }, (_, i) => item("b" + String(i).padStart(2, "0"), at - i));
test("of those nobody works in, the six newest of a project, each on its own", () => {
  const own = [branch("x", NEW + 5), branch("y", NOW - 5 * 3_600_000)];
  const out = archive(data([...own, stack([...many(8), item("stale", OLD)], 30)]));
  expect(ids(out)).toEqual(["x", "b00", "b01", "b02", "b03", "b04"]);
  expect(ids(out).length).toBe(BRANCH_CAP);
  expect(out.links.filter((l) => l.from === "project:a").map((l) => l.to)).toContain("b00");
});
test("more than six worked in: the rest go into one stack, and their wires with them", () => {
  const b = Array.from({ length: 9 }, (_, i) => branch("w" + i, OLD - i));
  const links = [...b.map((x) => on("c", x.id)), on("d", "w8")];
  const out = archive(data([chat("c"), chat("d"), ...b, stack([item("n", NEW)], 20)], links));
  expect(ids(out)).toEqual(["c", "d", "w0", "w1", "w2", "w3", "w4", "w8", "n", "branches:a"]);
  expect(out.objects.find((o) => o.id === "branches:a")).toMatchObject({ sub: "3", items: [{ id: "w5" }, { id: "w6" }, { id: "w7" }] });
  expect(out.links.filter((l) => l.kind === "on" && l.to === "branches:a")).toEqual([on("c", "branches:a")]);
  expect(ids(archive(data([chat("c"), ...b.slice(0, 7)], links.slice(0, 7))))).toEqual(["c", "w0", "w1", "w2", "w3", "w4", "w5", "w6"]); // one over is no stack
});
test("the notes' stack is no branch stack", () => {
  expect(ids(archive(data([stack([item("n", OLD)], 9, "notes:a")])))).toEqual(["notes:a"]);
});
test("a poll that changes nothing gives the same objects", () => {
  const d = data([stack([item("b1", NEW), item("b2", NEW)])]);
  expect(archive(d).objects[1]).toBe(archive(d).objects[1]);
});
test("a branch brought back from a stack is an object of its own", () => {
  const b = obj("b3", "branch", { at: OLD, sub: "Branch" });
  expect(ids(archive(data([stack([item("b1", NEW), item("b3", OLD)])]), held({ revealed: new Map([["b3", b]]) })))).toEqual(["b1", "b3"]);
});
test("no wire or event ends at what is hidden", () => {
  const d: MapData = { ...data([chat("c", "off"), past("p")], [{ from: "c", to: "p", kind: "parent" }]), events: [{ ts: NOW, from: "c", to: "p", kind: "message" }] };
  expect([archive(d).links, archive(d).events]).toEqual([[], []]);
});
test("what comes back onto something is drawn at a free place beside it; nothing else moves", () => {
  const at = new Map([["a", { x: 0, y: 0 }], ["b", { x: 10, y: 5 }], ["ring", { x: 300, y: 0 }], ["c", { x: 340, y: 40 }], ["d", { x: 900, y: 900 }]]);
  const box = { w: 130, h: 92 }, boxes = new Map([["a", box], ["b", box], ["ring", { w: 260, h: 260, circle: true }], ["c", box], ["d", box]]);
  const groups = new Map([...boxes.keys()].map((id) => [id, "p"]));
  const out = nudge(at, new Set(["b", "c", "d"]), boxes, groups);
  expect(out.nudged).toEqual(["b", "c"]);
  for (const id of ["a", "ring", "d"]) expect(out.at.get(id)).toEqual(at.get(id)!);
  const p = out.at.get("b")!;
  expect(Math.abs(p.x) >= 130 || Math.abs(p.y) >= 92).toBe(true);
  expect(at.get("b")).toEqual({ x: 10, y: 5 }); // the layout's own is left as it was
});
test("hidden objects are not sent as placed, and come back to their place with nothing moved", () => {
  const d = data([chat("c"), past("p"), branch("old"), branch("new", NEW)]);
  const place = (m: MapData, s: Shared) => layoutGraph(clustersFor(m.objects, m.links), LAYOUT_ASPECT, withShared(undefined, s, m.objects));
  const none: Shared = { v: 0, places: {} };
  const all = place(d, none), stored: Shared = { v: 1, places: unsent(all, none, d.objects) };
  const alive = archive(d);
  expect(Object.keys(unsent(place(alive, none), none, alive.objects)).sort()).toEqual(["project:a", "project:a/c", "project:a/new"]);
  const back = archive(d, held({ chats: new Set(["p"]) }));
  const before = place(alive, stored), after = place(back, stored);
  for (const id of ["c", "new"]) expect(after.at.get(id)).toEqual(before.at.get(id)!);
  expect(after.mem!.get("p")).toEqual(all.mem!.get("p"));
});
