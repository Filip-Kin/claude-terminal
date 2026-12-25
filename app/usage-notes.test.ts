import { describe, expect, test } from "bun:test";
import notes from "../public/usage-notes.json";
import { usageNotesLine } from "./usage-notes";

const at = (iso: string) => usageNotesLine(notes, Date.parse(iso));

describe("usageNotesLine", () => {
  test("after the reset of Dec 24: reset used, plan end, Detroit 24-hour time", () => {
    expect(at("2026-12-25T05:30:00Z")).toBe("2x usage until Jan 3 19:00 · Free reset used · Ration 100% by Dec 27 14:00");
  });
  test("the plan end goes first, the used reset with the weekly window", () => {
    expect(at("2026-12-27T19:00:00Z")).toBe("2x usage until Jan 3 19:00 · Free reset used");
    expect(at("2026-12-28T07:00:00Z")).toBe("2x usage until Jan 3 19:00");
  });
  test("a note with its own date text", () => {
    expect(usageNotesLine([{ label: "Offer", until: "2026-12-25T08:00:00Z", show: "Dec 24" }], Date.parse("2026-12-24T12:00:00Z"))).toBe("Offer until Dec 24");
  });
  test("null after all", () => {
    expect(at("2027-01-04T00:00:00Z")).toBeNull();
  });
});
