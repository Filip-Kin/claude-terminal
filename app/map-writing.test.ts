// Writing in a box on the map: the map still zooms, what arrives takes nothing from the box, a click on what
// is done clears it, and what is picked asks for nothing.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { wheelZooms } from "./map-gesture";
import { writing } from "./map-ask";
import { readsOf } from "./map-attention";
import { mostUrgent, statusOf } from "./chatmap-layout";
import { paint, type PaintHub, type PaintItem } from "./map-paint";
import { createEase } from "./map-ease";
import { rippling } from "./map-fx";
import type { MapStatus } from "./map-model";

const src = (f: string) => readFileSync(join(import.meta.dir, f), "utf8");
type El = { scrollTop: number; scrollHeight: number; clientHeight: number; parentElement: El | null; scrolls?: boolean };
const el = (parentElement: El | null, over: Partial<El> = {}): El => ({ scrollTop: 0, scrollHeight: 100, clientHeight: 100, parentElement, ...over });
const scrolls = (x: unknown) => !!(x as El).scrolls;

test("the wheel zooms over the map, a window's header and its input; a text that can scroll that way keeps it", () => {
  const root = el(null), head = el(el(root)), input = el(el(root)), draft = el(root, { scrollHeight: 300, scrollTop: 50, scrolls: true });
  for (const target of [head, input]) for (const dy of [-100, 100]) expect(wheelZooms(target, root, dy, scrolls)).toBe(true);
  expect(wheelZooms(draft, root, -100, scrolls)).toBe(false);
  expect(wheelZooms(draft, root, 100, scrolls)).toBe(false);
  draft.scrollTop = 0;
  expect(wheelZooms(draft, root, -100, scrolls)).toBe(true); // at its top already
  expect(wheelZooms(draft, root, 100, scrolls)).toBe(false);
});

test("the window written in stays a window however far the map is zoomed out", () => {
  const hub: PaintHub = { id: "project:p", x: 0, y: 0, r: 500, chars: 4, top: 0, count: 1, weight: 0.5, status: "busy", lively: true, ring: false, dials: false };
  const item: PaintItem = { id: "c", hub: hub.id, from: null, role: "member", x: 300, y: 100, live: true, chars: 4, w: 240, h: 180, window: true, morph: true, disc: 44, ring: false, grow: 1, weight: 0.3, dim: false, status: "busy" };
  const covers = (typing: string | null) => paint({ hubs: [hub], items: [item], links: [], sparks: [], marked: new Set(), active: new Set(), size: { w: 412, h: 915 }, narrow: true, now: 0, held: 1, at: 0, rest: true, ease: createEase(), typing }, { x: -2000, y: -4000, k: 0.1 }, new Map(), new Map()).scene.covers;
  expect(covers(null)).toHaveLength(0);
  expect(covers("c")[0].form).toBe(1);
});

test("written in: a box with the focus and text. The list is not scrolled then", () => {
  expect([writing(true, "half a sent"), writing(true, "  "), writing(false, "a draft")]).toEqual([true, false, false]);
  expect(src("main.tsx")).toContain("if (typingNow && !forceBottom.current)");
});

const chat = (id: string, status: MapStatus, group = "project:p") => ({ id, status, group, at: 5, open: { chat: id } });

test("a click reads the finished chat; on the project, every finished one in it; never a busy one", () => {
  const all = [chat("a", "ready"), chat("b", "ready"), chat("c", "busy"), chat("d", "waiting"), chat("e", "ready", "project:q")];
  expect(readsOf(all, "a")).toEqual([{ chat: "a", at: 5 }]);
  expect(readsOf(all, "project:p").map((r) => r.chat)).toEqual(["a", "b"]);
  expect(readsOf(all, "c")).toEqual([]);
});

test("the project's pill goes when its last finished chat is read", () => {
  const read = new Set<string>(), objects = [chat("a", "ready"), chat("b", "ready")].map((o) => ({ ...o, status: "idle" as MapStatus, direct: true }));
  const hubState = () => mostUrgent(objects.map((o) => statusOf(o, (id) => !read.has(id))));
  expect(hubState()).toBe("ready");
  read.add("a");
  expect(hubState()).toBe("ready");
  read.add("b");
  expect(hubState()).toBe("idle");
});

test("the pill says Done", () => {
  expect(src("chatmap.tsx")).toContain('"✓ Done"');
  for (const f of ["chatmap.tsx", "main.tsx", "map-say.tsx", "map-composer.tsx"]) expect(src(f)).not.toMatch(/[>"'`✓]\s?Ready[<"'`]/);
});

test("a picked object asks for no frames and no ripple: its highlight is steady", () => {
  expect(rippling([{ ring: "found" }], 10)).toBe(false);
  for (const line of src("styles.css").split("\n").filter((l) => /picked|\.found|\.lit|focusing/.test(l))) expect(line).not.toMatch(/animation/);
  expect(src("chatmap.tsx")).not.toContain("arrived.set(found");
});
