import { test, expect } from "bun:test";
import { hubUnder, matching, titleOpens } from "./map-tap";

test("empty space belongs to the closest light it is in, else to Home", () => {
  const hubs: [string, { x: number; y: number; r: number }][] = [["a", { x: 0, y: 0, r: 100 }], ["b", { x: 150, y: 0, r: 100 }]];
  expect([hubUnder({ x: 60, y: 0 }, hubs, "home"), hubUnder({ x: 90, y: 0 }, hubs, "home"), hubUnder({ x: 0, y: 500 }, hubs, "home")]).toEqual(["a", "b", "home"]);
});

test("search finds by name, projects first", () => {
  const o = (id: string, label: string, group?: string) => ({ id, kind: "chat", label, weight: 0, group });
  expect(matching([o("1", "coc war", "p"), o("p", "coc-bot"), o("2", "other", "p")], "COC")).toEqual(["p", "1"]);
  expect(matching([o("1", "coc")], "c")).toEqual([]);
});

test("a title opens in one tap only where there is something to open", () => {
  expect(titleOpens({ kind: "chat", label: "a", open: { chat: "c" } })).toBe(true);
  expect(titleOpens({ kind: "chat", label: "sub", open: { chat: "c", spawned: "k" } })).toBe(true);
  expect(titleOpens({ kind: "chat", label: "closed" })).toBe(false);
});
