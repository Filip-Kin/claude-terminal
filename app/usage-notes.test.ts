import { describe, expect, test } from "bun:test";
import notes from "../public/usage-notes.json";
import { usageNotesLine } from "./usage-notes";

const at = (iso: string) => usageNotesLine(notes, Date.parse(iso));

describe("usageNotesLine", () => {
  test("both live, Detroit 24-hour time", () => {
    expect(at("2026-12-22T12:00:00Z")).toBe("2x usage until Jan 3 19:00 · Free reset until Dec 24");
  });
  test("first only after the second expires", () => {
    expect(at("2026-12-25T08:00:00Z")).toBe("2x usage until Jan 3 19:00");
  });
  test("null after both", () => {
    expect(at("2027-01-04T00:00:00Z")).toBeNull();
  });
});
