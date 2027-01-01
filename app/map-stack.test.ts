import { test, expect } from "bun:test";
import { watchStack } from "./map-stack";
import type { MapItem } from "./map-model";

const answer = (status: number, items?: MapItem[]) => new Response(JSON.stringify(items ? { id: "s", items } : { error: "Not found" }), { status });

test("the whole list is asked for while the stack is open, and not after", async () => {
  const asked: string[] = [], got: MapItem[][] = [];
  const stop = watchStack("past:a b", (i) => got.push(i), async (url) => { asked.push(url); return answer(200, [{ id: "1", label: "one" }]); }, 5, () => false);
  await Bun.sleep(30);
  stop();
  const n = asked.length;
  await Bun.sleep(20);
  expect(asked[0]).toBe("/app/api/chat-map/stack?id=past%3Aa%20b");
  expect(n).toBeGreaterThan(1);
  expect(asked.length).toBe(n);
  expect(got[0]).toHaveLength(1);
});

test("a server without the route is asked once, and a hidden tab not at all", async () => {
  let n = 0;
  const a = watchStack("s", () => { throw new Error("nothing to take"); }, async () => { n++; return answer(404); }, 5, () => false);
  await Bun.sleep(25);
  expect(n).toBe(1);
  let m = 0;
  const b = watchStack("s", () => {}, async () => { m++; return answer(200, []); }, 5, () => true);
  await Bun.sleep(20);
  expect(m).toBe(0);
  a(); b();
});
