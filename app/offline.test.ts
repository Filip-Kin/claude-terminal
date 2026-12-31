import { test, expect } from "bun:test";
import { wholeCopy } from "./offline";

const rows = (...idx: number[]) => idx.map((i) => ({ idx: i }));
test("a cached chat with missing messages is not a copy", () => {
  expect(wholeCopy(rows(0, 1, 2), 3)).toBe(true);
  expect(wholeCopy([], 5908)).toBe(false); // 2026-12-31: opened as an empty chat
  expect(wholeCopy(rows(3, 4), 5)).toBe(false);
  expect(wholeCopy(rows(0, 2, 3), 3)).toBe(false);
});
