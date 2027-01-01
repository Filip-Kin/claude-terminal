import { test, expect } from "bun:test";
import { hubUnder, matching, titleOpens, chatOf, askOf, onlyNoticed } from "./map-tap";
import { noticedIn } from "./notices.ts";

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

test("a chat object takes the bell and its unseen notices; a subagent, an artifact and a branch do not", () => {
  expect(chatOf({ kind: "chat", open: { chat: "a" } })).toBe("a");
  expect(chatOf({ kind: "past-chat", open: { chat: "b" } })).toBe("b");
  expect(chatOf({ kind: "chat", inner: true, open: { chat: "a" } })).toBeNull();
  expect(chatOf({ kind: "chat", open: { chat: "a", spawned: "sub:1" } })).toBeNull();
  expect(chatOf({ kind: "artifact", open: { chat: "a", artifact: "k" } })).toBeNull();
  const held = (chat: string, seen?: boolean) => ({ id: chat + seen, seq: 1, chat, chatTitle: "", kind: "notice" as const, head: "", text: "", user: "", at: 0, ...(seen ? { seen } : {}) });
  expect(noticedIn({ since: 0, list: [held("b"), held("a"), held("b"), held("c", true)] })).toBe("a:n b:n");
  expect(noticedIn({ since: 0, list: [held("a"), { ...held("a"), id: "q", kind: "question" as const }, held("a")] })).toBe("a:q");
});

test("a question is waiting, a notice is a notice, both are the question; a project the same over its members", () => {
  const noticed = new Map([["n", "n"], ["q", "q"]]);
  expect(askOf("idle", ["n"], noticed)).toEqual({ status: "waiting", noticed: true });
  expect(askOf("idle", ["q"], noticed)).toEqual({ status: "waiting", noticed: false });
  expect(askOf("waiting", ["n"], noticed)).toEqual({ status: "waiting", noticed: false });
  expect(askOf("idle", ["x", "n", "q"], noticed)).toEqual({ status: "waiting", noticed: false }); // a stack
  expect(askOf("busy", ["x"], noticed)).toEqual({ status: "busy", noticed: false });
  expect(onlyNoticed([{ status: "waiting", noticed: true }, { status: "busy" }])).toBe(true);
  expect(onlyNoticed([{ status: "waiting", noticed: true }, { status: "waiting" }])).toBe(false);
  expect(onlyNoticed([{ status: "waiting" }])).toBe(false);
});
