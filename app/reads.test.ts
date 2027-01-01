import { expect, test } from "bun:test";
import { createReadPusher } from "./reads";

test("one tap, one POST: marks set together go together, and a sent one is not sent again", () => {
  const posts: Record<string, number>[] = [], due: (() => void)[] = [];
  const reads = createReadPusher(async (r) => { posts.push(r); }, (run) => due.push(run));
  reads.push("a", 5); reads.push("a", 7); reads.push("a", 7); reads.push("b", 1);
  due.splice(0).forEach((run) => run());
  expect(posts).toEqual([{ a: 7, b: 1 }]);
  reads.push("a", 7); reads.push("a", 6);
  expect(due).toHaveLength(0);
  reads.push("a", 9); due.splice(0).forEach((run) => run());
  expect(posts[1]).toEqual({ a: 9 });
});
