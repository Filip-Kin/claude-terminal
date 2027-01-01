import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { choosePlan, needsSignIn, renewedSignin } from "./pick";

const run = async (plan: { id: string; label: string; login?: boolean }, reply: () => Promise<{ plans?: unknown; error?: string }>, flow = true) => {
  const got = { done: 0, lines: [] as string[], signIn: 0, posted: 0 };
  await choosePlan(plan, flow, () => { got.posted++; return reply(); }, { done: () => got.done++, refused: (l) => got.lines.push(l), signIn: () => got.signIn++ });
  return got;
};
const work = { id: "p1", label: "Work", login: true };

test("a refused pick says why and changes nothing", async () => {
  expect(await run(work, async () => ({ error: "Plan sync unavailable" }))).toEqual({ done: 0, lines: ["Plan sync unavailable"], signIn: 0, posted: 1 });
  expect(await run(work, async () => { throw new Error("offline"); })).toEqual({ done: 0, lines: ["Plan not changed: server not reached"], signIn: 0, posted: 1 });
  expect((await run(work, async () => ({ plans: [] }))).done).toBe(1);
});

test("a plan with no login opens its sign-in instead of failing", async () => {
  expect(await run({ ...work, login: false }, async () => ({ plans: [] }))).toEqual({ done: 0, lines: ["Work: sign-in needed"], signIn: 1, posted: 0 });
  expect(needsSignIn({ ...work, login: false }, false)).toBe(false); // where a pasted token is the way in, no login is no fault
});

test("the composer's menus mark such a plan and no pick or rename swallows its error", () => {
  const main = readFileSync(join(import.meta.dir, "main.tsx"), "utf8");
  expect(main).toContain("choosePlan(plan, planFlow,");
  expect(main).toContain('"Sign-in needed"');
  expect(main).not.toContain("catch { /* the next poll shows the real selection */ }");
  expect(main).not.toMatch(/api\.(setTitle|compact)\([^)]*\); \} catch \{ \/\* \*\/ \}/);
});

test("signing a plan in again keeps it: only a new plan gets the name step", () => {
  const prev = [{ ...work, login: false }];
  expect(renewedSignin(prev, { added: work.id, renewed: true })).toBe(true);
  expect(renewedSignin(prev, { added: work.id })).toBe(true);
  expect(renewedSignin([], { added: work.id, renewed: true })).toBe(true);
  expect(renewedSignin(prev, { added: "p2" })).toBe(false);
});
