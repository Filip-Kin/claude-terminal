import { test, expect, afterAll } from "bun:test";
import { HISTORY_MS, readTimed, retryTimeout } from "./read-timed";

let asked = 0;
const server = Bun.serve({ port: 0, async fetch(req) {
  const path = new URL(req.url).pathname;
  if (path === "/hang") await Bun.sleep(300);
  if (path === "/slow-body") return new Response(new ReadableStream({ async start(c) { c.enqueue(new TextEncoder().encode("{")); await Bun.sleep(300); c.close(); } }));
  return new Response("ok " + ++asked);
} });
afterAll(() => { server.stop(true); });
const url = (p: string) => `http://127.0.0.1:${server.port}${p}`;

test("30 s for a history", () => expect(HISTORY_MS).toBe(30_000));
test("an answer in time", async () => expect(await readTimed(url("/"), (r) => r.text(), 2000)).toStartWith("ok "));
test("none in time, or not all of it: timeout", async () => {
  await expect(readTimed(url("/hang"), (r) => r.text(), 50)).rejects.toThrow("timeout");
  await expect(readTimed(url("/slow-body"), (r) => r.json().catch(() => { throw new Error("HTTP 200"); }), 50)).rejects.toThrow("timeout");
});
test("a timeout is asked once more, by itself", async () => {
  let n = 0;
  expect(await retryTimeout(async () => { if (++n === 1) throw new Error("timeout"); return "rows"; })).toBe("rows");
  expect(n).toBe(2);
  n = 0;
  await expect(retryTimeout(async () => { n++; throw new Error("timeout"); })).rejects.toThrow("timeout");
  expect(n).toBe(2);
});
test("no second asking for another failure, or for a chat no longer wanted", async () => {
  let n = 0;
  await expect(retryTimeout(async () => { n++; throw new Error("not found"); })).rejects.toThrow("not found");
  await expect(retryTimeout(async () => { n++; throw new Error("timeout"); }, () => false)).rejects.toThrow("timeout");
  expect(n).toBe(2);
});
