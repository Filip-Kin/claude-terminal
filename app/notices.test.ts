// What the page does with the server's notices (notices.ts intake): toast once, tray, seen.
import { test, expect } from "bun:test";
import { intake, mark, toasts, unseen, type Notice, type Tray } from "./notices.ts";

const NOW = 10_000_000;
let seq = 0;
const notice = (chat: string, over: Partial<Notice> = {}): Notice => ({ id: `n${++seq}`, seq, chat, chatTitle: chat, kind: "finished", head: "Finished", text: "ok", user: "filip", at: NOW - 1000, ...over });
const empty: Tray = { since: 0, list: [] };
const res = (notices: Notice[], seen: string[] = []) => ({ seq: notices.at(-1)?.seq ?? seq, notices, seen });

test("a new notice is one toast, also after the same answer twice", () => {
  const n = notice("a");
  const one = intake(empty, res([n]), null, NOW);
  const two = intake(one.tray, res([n]), null, NOW);
  expect(toasts(two.tray).map((x) => x.id)).toEqual([n.id]);
  expect(two.tray.list).toHaveLength(1);
  expect(two.tray.since).toBe(n.seq);
});

test("finished while the page slept: one toast on load, none once seen", () => {
  const n = notice("a", { at: NOW - 3600_000 });
  const load = intake(empty, res([n]), null, NOW);
  expect(toasts(load.tray)).toHaveLength(1);
  const seen = intake(mark(load.tray, [n.id], { seen: true }), res([]), null, NOW);
  expect(toasts(seen.tray)).toEqual([]);
  expect(intake(empty, res([n], [n.id]), null, NOW).tray.list[0].seen).toBe(true); // seen on another device
});

test("the open, focused chat gets no toast and is reported seen", () => {
  const n = notice("a", { kind: "question" });
  const r = intake(empty, res([n]), "a", NOW);
  expect(toasts(r.tray)).toEqual([]);
  expect(r.ack).toEqual([n.id]);
});

test("a question answered elsewhere takes its toast with it", () => {
  const n = notice("a", { kind: "question" });
  const one = intake(empty, res([n]), null, NOW);
  expect(toasts(intake(one.tray, res([], [n.id]), null, NOW).tray)).toEqual([]);
});

test("a closed or timed-out toast stays unseen in the tray; a day-old one is tray only", () => {
  const n = notice("a");
  const closed = mark(intake(empty, res([n]), null, NOW).tray, [n.id], { gone: true });
  expect([toasts(closed).length, unseen(closed)]).toEqual([0, 1]);
  expect(toasts(intake(empty, res([notice("b", { at: NOW - 25 * 3600_000 })]), null, NOW).tray)).toEqual([]);
});

test("newest first, 50 kept", () => {
  const many = Array.from({ length: 60 }, (_, i) => notice("a", { at: NOW - 60_000 + i }));
  const t = intake(empty, res(many), null, NOW).tray;
  expect(t.list).toHaveLength(50);
  expect(t.list[0].id).toBe(many[59].id);
});
