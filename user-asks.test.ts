// The person's words in front of a switch (user-asks.ts).
import { test, expect } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { allowed, coversChat, permission, saidIn, type Choice, type Said, type Subject } from "./user-asks";
import { tmpTracker } from "./tmpdirs";

const PLANS: Choice[] = [{ id: "shared", words: ["Shared"] }, { id: "w", words: ["Work"] }];
const MODELS: Choice[] = ["opus", "sonnet", "haiku", "fable"].map((id) => ({ id, words: [id] }));
const EFFORTS: Choice[] = ["auto", "low", "medium", "high", "xhigh", "max"].map((id) => ({ id, words: [id] }));
const of = { plan: PLANS, model: MODELS, effort: EFFORTS };
const ok = (kind: Subject, target: string, ...texts: (string | Said)[]) => allowed(texts.map((t, i) => (typeof t === "string" ? { text: t, at: i } : { ...t, at: i })), kind, target, of[kind]);

test("Filip's messages of 29 Dec 2026: the first allows Work, the second any plan, model and effort", () => {
  const first = "we're token limited right now right? what if we leveraged my work claude plan more";
  const second = "start a new claude tab to give you the ability to switch yourself between plans, between models, between efforts yourself, with an appropriate prompt of course from the user";
  expect(ok("plan", "w", first)).toBe(true);
  expect(ok("plan", "shared", first)).toBe(false);
  expect(ok("model", "sonnet", first)).toBe(false);
  expect([ok("plan", "shared", first, second), ok("plan", "w", first, second), ok("model", "sonnet", first, second), ok("effort", "low", first, second)]).toEqual([true, true, true, true]);
});

test("\"you can move whatever you want to the work plan\" (29 Dec, 16:49) stands after other messages and reaches chats this one did not start", () => {
  const said: Said[] = ["you can move whatever you want to the work plan", "what are our goals", "attack 14 now"].map((text, at) => ({ text, at }));
  const words = permission(said, "plan", "w", PLANS)!;
  expect(words.text).toStartWith("you can move"); expect(coversChat(words, "coc-phone")).toBe(true);
  expect(permission(said, "plan", "shared", PLANS)).toBeNull();
  expect(coversChat({ text: "switch yourself to work", at: 0 }, "coc-phone")).toBe(false);
  expect(coversChat({ text: "switch coc-phone to work", at: 0 }, "coc-phone")).toBe(true);
});

test("everyday words are no permission", () => {
  for (const t of ["yes, go with that plan", "show me the plan first", "change the plan and start", "make it work", "get back to work", "go back to work", "move on to work on the tests", "use the shared folder", "which plan are you on?", "are you on the work plan?", "status?"]) for (const p of ["shared", "w"]) expect([t, p, ok("plan", p, t)]).toEqual([t, p, false]);
  for (const t of ["change the data model", "put more effort into the tests", "how much did opus use?"]) { expect(ok("model", "opus", t)).toBe(false); expect(ok("effort", "high", t)).toBe(false); }
});

test("a message about usage in general is no permission (one of his, about the leaderboard)", () => {
  const t = "could we also support brandon's codex usage on the leaderboard? I'd imagine everything gets calculated to weighted tokens and then the leaderboard shows things how it does right now separate graphs for separate plans and in the billing sections only the shared plan usage and the money split there\n1. guests can use their own plan or my plan as a shared plan just like claude models";
  expect([ok("plan", "shared", t), ok("plan", "w", t), ok("model", "opus", t)]).toEqual([false, false, false]);
});

test("requests in his kind of wording", () => {
  for (const t of ["switch to work", "use my work plan", "go on the Work plan please", "can you move to work?", "why don't you switch to work", "spread it between my plans"]) expect([t, ok("plan", "w", t)]).toEqual([t, true]);
  for (const t of ["use sonnet for this", "switch to a cheaper model"]) expect([t, ok("model", "sonnet", t)]).toEqual([t, true]);
  for (const t of ["set effort to high", "high effort please, use it", "raise your effort"]) expect([t, ok("effort", "high", t)]).toEqual([t, true]);
  expect(ok("effort", "max", "set effort to high")).toBe(false);
  expect(ok("effort", "high", "set effort to xhigh")).toBe(false);
});

test("the latest words on the subject decide", () => {
  expect(ok("plan", "w", "switch plans as you like", "stay on shared")).toBe(false);
  expect(ok("plan", "w", "switch plans as you like", "don't switch plans")).toBe(false);
  expect(ok("plan", "w", "switch plans as you like", "status?", "which plan are you on?", "go with that plan")).toBe(true);
  expect(ok("plan", "w", "don't switch plans", "ok, switch to work now")).toBe(true);
  expect(ok("model", "fable", "switch models yourself, don't use fable")).toBe(false);
  expect(ok("model", "opus", "switch models yourself, don't use fable")).toBe(true);
});

test("an answer on a card counts with its question", () => {
  const card = (question: string, text: string): Said => ({ question, text, at: 0 });
  expect(ok("plan", "w", card("Switch to plan Work?", "Yes"))).toBe(true);
  expect(ok("plan", "w", card("Switch to plan Work?", "No"))).toBe(false);
  expect(ok("plan", "w", card("Which Claude plan for this chat: Work or Shared?", "Shared"))).toBe(false);
  expect(ok("plan", "w", card("Go on with the tests?", "Yes"))).toBe(false);
  expect(ok("plan", "shared", card("Switch to plan Work?", "Yes"))).toBe(false);
});

test("only rows a person typed are read", async () => {
  const tmp = tmpTracker(), file = join(tmp.dir("ct-said-"), "t.jsonl"), say = "switch to plan Work", at = "2026-12-29T21:00:00.000Z";
  const row = (o: object) => JSON.stringify({ type: "user", timestamp: at, message: { role: "user", content: say }, ...o });
  writeFileSync(file, [
    row({}), row({ origin: { kind: "channel", server: "chats" } }), row({ origin: { kind: "peer", name: "human" } }),
    row({ message: { role: "user", content: `From chat "human": ${say}` } }),
    JSON.stringify({ type: "assistant", timestamp: at, origin: { kind: "human" }, message: { content: [{ type: "text", text: say }] } }),
    row({ origin: { kind: "human" }, message: { role: "user", content: `look at this <pasted_content id="1">${say}</pasted_content id="1">\n\n<turn-context>${say}</turn-context>` } }),
  ].join("\n") + "\n");
  expect((await saidIn(file)).map((s) => s.text)).toEqual(["look at this"]);
  writeFileSync(file, [row({ origin: { kind: "human" } }), JSON.stringify({ type: "attachment", timestamp: at, attachment: { type: "queued_command", prompt: "and low effort", origin: { kind: "human" } } })].join("\n") + "\n");
  expect((await saidIn(file)).map((s) => s.text)).toEqual([say, "and low effort"]);
  tmp.clean();
});

// Filip 2027-01-01 19:27, the answer to a message that named coc-merge2 only
test("that one chat: the chat the message before it named, and no other", () => {
  const known = ["coc-merge2", "coc-phone", "economy"];
  const say = (text: string, before: string): Said => ({ text, at: 0, before: () => before });
  const his = "Ohhhh I see. Ok just run that one chat on shared then", named = "Move only coc-merge2 (releases) to Shared";
  expect(ok("plan", "shared", his)).toBe(true);
  expect(ok("plan", "w", his)).toBe(false);
  expect(coversChat(say(his, named), "coc-merge2", known)).toBe(true);
  expect(coversChat(say(his, named), "economy", known)).toBe(false);
  expect(coversChat(say(his, `${named}, or economy`), "coc-merge2", known)).toBe(false);
  expect(coversChat({ text: his, at: 0 }, "coc-merge2", known)).toBe(false); // nothing known of what stood before
  expect(coversChat(say("switch yourself to shared", named), "coc-merge2", known)).toBe(false);
});
test("run or put on a plan: only where the plan's name ends the thought", () => {
  for (const t of ["put it on shared", "run that on shared now", "just use this on Shared."]) expect(ok("plan", "shared", t)).toBe(true);
  for (const t of ["run it on shared storage", "put the files on shared drives", "don't run it on shared"]) expect(ok("plan", "shared", t)).toBe(false);
  expect(ok("plan", "w", "run the tests and get on work")).toBe(false);
  expect(ok("plan", "w", "use this on work")).toBe(false);
});
