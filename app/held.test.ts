import { test, expect } from "bun:test";
import { settleHeld } from "./held";

test("a message the server no longer holds loses its queued mark, one it still holds keeps it", () => {
  const a = { kind: "user", text: "a", uuid: "1", held: true, wait: "compact" }, b = { kind: "user", text: "b", uuid: "2", held: true };
  const out = settleHeld([{ kind: "assistant", text: "x" }, a, b], [{ kind: "user", text: "b", uuid: "2", held: true }]);
  expect(out.map((x) => !!x.held)).toEqual([false, false, true]);
  expect(out[1]!.wait).toBeUndefined();
  expect(out[2]).toBe(b);
  const none = [{ kind: "user", text: "a" }];
  expect(settleHeld(none, [])).toBe(none);
});
