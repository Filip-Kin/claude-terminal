import { describe, expect, test } from "bun:test";
import notes from "../public/usage-notes.json";
import { usageNotesLine } from "./usage-notes";

const at = (iso: string) => usageNotesLine(notes, Date.parse(iso));

describe("usageNotesLine", () => {
  test("2x usage alone until it ends", () => {
    expect(at("2026-12-25T06:00:00Z")).toBe("2x usage until Jan 3");
    expect(at("2027-01-03T23:59:00Z")).toBe("2x usage until Jan 3");
  });
  test("a note with its own date text", () => {
    expect(usageNotesLine([{ label: "Offer", until: "2026-12-25T08:00:00Z", show: "Dec 24" }], Date.parse("2026-12-24T12:00:00Z"))).toBe("Offer until Dec 24");
  });
  test("null after all", () => {
    expect(at("2027-01-04T00:00:00Z")).toBeNull();
  });
});
