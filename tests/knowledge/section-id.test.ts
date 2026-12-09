import { describe, expect, it } from "vitest";
import { normalizeSectionId, sectionIdOf, slugify } from "../../src/knowledge/section-id.js";

describe("section identifiers", () => {
  it("uses the section number when the heading has one", () => {
    expect(sectionIdOf({ sectionNumber: "19.3", sectionTitle: "19.3 Response Commitments" })).toBe("19.3");
    expect(sectionIdOf({ sectionNumber: "7", sectionTitle: "7. Learning" })).toBe("7");
    expect(sectionIdOf({ sectionNumber: "19.3.", sectionTitle: "x" })).toBe("19.3");
  });

  it("falls back to a slug of the heading", () => {
    expect(sectionIdOf({ sectionNumber: null, sectionTitle: "Annual Leave" })).toBe("annual-leave");
    expect(sectionIdOf({ sectionTitle: "Annual Leave & Carry-over (2026)" })).toBe("annual-leave-carry-over-2026");
    expect(sectionIdOf({ sectionNumber: "", sectionTitle: "Sick Leave" })).toBe("sick-leave");
  });

  it("never produces an empty id", () => {
    expect(slugify("???")).toBe("section");
    expect(slugify("")).toBe("section");
  });

  it("accepts caller input leniently, so a citation always round-trips", () => {
    for (const [input, expected] of [
      ["19.3", "19.3"],
      [" 19.3. ", "19.3"],
      ["annual-leave", "annual-leave"],
      ["Annual Leave", "annual-leave"],
      ["  ANNUAL   leave ", "annual-leave"],
    ] as const) {
      expect(normalizeSectionId(input), input).toBe(expected);
    }
    // Round trip for both kinds of id.
    for (const chunk of [{ sectionNumber: "19.3", sectionTitle: "19.3 X" }, { sectionTitle: "Annual Leave" }]) {
      expect(normalizeSectionId(sectionIdOf(chunk))).toBe(sectionIdOf(chunk));
    }
  });
});
