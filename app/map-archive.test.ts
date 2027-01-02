import { test, expect } from "bun:test";
import { ACTIVE_MS, archive, wantsList, type Held } from "./map-archive";
import { clustersFor, layoutGraph, LAYOUT_ASPECT } from "./chatmap-layout";
import { unsent, withShared, type Shared } from "./map-shared";
import type { MapData, MapItem, MapLink, MapObject } from "./map-model";

const NOW = 1_800_000_000_000, OLD = NOW - ACTIVE_MS - 1, NEW = NOW - 1000;
const obj = (id: string, kind: string, over: Partial<MapObject> = {}): MapObject => ({ id, kind, label: id, weight: 0.1, ...(kind === "project" ? {} : { group: "project:a" }), ...over });
const hub = obj("project:a", "project");
const data = (objects: MapObject[], links: MapLink[] = []): MapData => ({ objects: [hub, ...objects], links, events: [], now: NOW });
const held = (over: Partial<Held> = {}): Held => ({ chats: new Set(), revealed: new Map(), lists: new Map(), ...over });
const ids = (d: MapData) => d.objects.map((o) => o.id).filter((id) => id !== "project:a");
const past = (id: string) => obj(id, "past-chat", { open: { chat: id }, at: NEW, status: "off" });
const chat = (id: string, status: MapObject["status"] = "idle") => obj(id, "chat", { status, open: { chat: id } });
const branch = (id: string, at = OLD, sub = "Branch") => obj(id, "branch", { at, sub });
const item = (id: string, at: number): MapItem => ({ id, label: id, at, sub: "Worktree" });
const stack = (items: MapItem[], total = items.length, id = "branches:a") => obj(id, "branch-stack", { sub: String(total), items });

test("past chats and their stacks are never drawn", () => {
  expect(ids(archive(data([past("p"), obj("past:a", "past-stack", { sub: "3" })])))).toEqual([]);
});
test("a past chat that is picked, open or revealed stays while that holds", () => {
  const d = data([past("p"), past("q")]);
  expect(ids(archive(d, held({ chats: new Set(["p"]) })))).toEqual(["p"]);
  expect(ids(archive(d, held({ revealed: new Map([["q", past("q")]]) })))).toEqual(["q"]);
  expect(ids(archive(d))).toEqual([]);
});
test("a past chat a live chat is wired to stays; one wired to an ended chat does not", () => {
  const link = [{ from: "c", to: "p", kind: "parent" }];
  expect(ids(archive(data([chat("c"), past("p")], link)))).toEqual(["c", "p"]);
  expect(ids(archive(data([chat("c", "off"), past("p")], link)))).toEqual(["c"]);
});
test("a branch shows while a live chat works in it, for 48 h after a change, or as the default of a busy project", () => {
  const d = (c: MapObject[]) => data([...c, branch("old"), branch("new", NEW), branch("edge", NOW - ACTIVE_MS), branch("main", OLD, "Default")]);
  expect(ids(archive(d([])))).toEqual(["new", "edge"]);
  expect(ids(archive(d([chat("c", "off")])))).toEqual(["c", "new", "edge"]);
  expect(ids(archive(d([chat("c")])))).toEqual(["c", "new", "edge", "main"]);
  const wired = archive(data([chat("c", "busy"), branch("old")], [{ from: "c", to: "old", kind: "on" }]));
  expect(ids(wired)).toEqual(["c", "old"]);
});
test("a branch stack holds its active ones only; one left shows as itself, none leaves nothing", () => {
  const three = archive(data([stack([item("b1", NEW), item("b2", NEW), item("b3", OLD)])]));
  expect(three.objects[1]).toMatchObject({ kind: "branch-stack", sub: "2" });
  expect(three.objects[1].items!.map((m) => m.id)).toEqual(["b1", "b2"]);
  const one = archive(data([stack([item("b1", NEW), item("b3", OLD)])]));
  expect(ids(one)).toEqual(["b1"]);
  expect(one.objects[1]).toMatchObject({ kind: "branch", sub: "Worktree", group: "project:a" });
  expect(one.links).toContainEqual({ from: "project:a", to: "b1", kind: "member" });
  expect(ids(archive(data([stack([item("b3", OLD)])])))).toEqual([]);
});
test("the notes' stack is no branch stack", () => {
  expect(ids(archive(data([stack([item("n", OLD)], 9, "notes:a")])))).toEqual(["notes:a"]);
});
test("a poll that changes nothing gives the same stack object", () => {
  const d = data([stack([item("b1", NEW), item("b2", NEW)])]);
  expect(archive(d).objects[1]).toBe(archive(d).objects[1]);
});
test("the whole list is wanted only where all the listed ones are active, and is counted", () => {
  const short = stack([item("b1", NEW), item("b2", NEW)], 5);
  expect(wantsList(short, NOW)).toBe(true);
  expect(wantsList(stack([item("b1", NEW), item("b2", OLD)], 5), NOW)).toBe(false);
  const all = [item("b1", NEW), item("b2", NEW), item("b3", NEW), item("b4", OLD)];
  expect(archive(data([short]), held({ lists: new Map([["branches:a", all]]) })).objects[1].sub).toBe("3");
});
test("a branch brought back from a stack is an object of its own", () => {
  const b = obj("b3", "branch", { at: OLD, sub: "Branch" });
  const out = archive(data([stack([item("b1", NEW), item("b2", NEW), item("b3", OLD)])]), held({ revealed: new Map([["b3", b]]) }));
  expect(ids(out)).toEqual(["branches:a", "b3"]);
});
test("no wire or event ends at what is hidden", () => {
  const d: MapData = { ...data([chat("c", "off"), past("p")], [{ from: "c", to: "p", kind: "parent" }]), events: [{ ts: NOW, from: "c", to: "p", kind: "message" }] };
  expect([archive(d).links, archive(d).events]).toEqual([[], []]);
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
