import { test, expect } from "bun:test";
import { isUnread } from "./unread";

test("unread: opened before, changed since, and not the chat on screen", () => {
  const read = { a: 100 };
  expect(isUnread("a", 101, read, null)).toBe(true);
  expect(isUnread("a", 100, read, null)).toBe(false);
  expect(isUnread("a", 101, read, "a")).toBe(false);
  expect(isUnread("never-opened", 101, read, null)).toBe(false);
});
