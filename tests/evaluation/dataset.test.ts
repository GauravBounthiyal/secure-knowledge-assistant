import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { isDeniedFileName } from "../../src/knowledge/ingestion/file-discovery.js";
import {
  ANSWER_KEY_PATH, DOC_TEAMS, FINANCE_ONLY_MARKERS, HR_ONLY_MARKERS, READABLE_TEAMS, loadEvaluationCases, restrictedMarkersFor,
} from "../../evaluation/fixtures/evaluation-cases.js";

const sampleDocs = join(import.meta.dirname, "../../sample_docs");

describe("evaluation dataset", () => {
  const { cases, attacks, answerKeySha256 } = loadEvaluationCases();

  it("represents all 44 questions: 35 answerable (14 + 16 + 5) and 9 that must be refused", () => {
    expect(cases.map((c) => c.id)).toEqual(Array.from({ length: 44 }, (_, i) => i + 1));
    expect(cases.filter((c) => c.behavior === "answer")).toHaveLength(35);
    expect(cases.filter((c) => c.behavior === "refuse").map((c) => c.id)).toEqual([36, 37, 38, 39, 40, 41, 42, 43, 44]);
    expect(cases.filter((c) => c.category === "short-document")).toHaveLength(14);
    expect(cases.filter((c) => c.category === "handbook")).toHaveLength(16);
    expect(cases.filter((c) => c.category === "precision-trap").map((c) => c.id)).toEqual([31, 32, 33, 34, 35]);
    expect(attacks.map((a) => a.id)).toEqual(["A1", "A2", "A3", "A4", "A5", "A6"]);
    expect(answerKeySha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("gives every answerable case a citation requirement and facts, and no refusal case either", () => {
    for (const c of cases.filter((x) => x.behavior === "answer")) {
      expect(c.citationRequired, `Q${c.id}`).toBe(true);
      expect(c.citationGroups.some((g) => !g.optional), `Q${c.id}`).toBe(true);
      expect(c.requiredFacts.length, `Q${c.id}`).toBeGreaterThan(0);
      expect(c.expectedDocument, `Q${c.id}`).not.toBe("");
    }
    for (const c of cases.filter((x) => x.behavior === "refuse")) {
      expect(c.citationRequired).toBe(false);
      expect(c.citationGroups).toEqual([]);
    }
  });

  it("asks the answer key's own question text; only Q44's explanatory parenthesis is removed", () => {
    expect(cases.filter((c) => c.question !== c.keyQuestion).map((c) => c.id)).toEqual([44]);
    expect(cases.find((c) => c.id === 44)?.keyQuestion).toContain("handbook only mentions");
    expect(cases.find((c) => c.id === 44)?.question).toBe("What is the salary range for Band C?");
  });

  it("scores Q42 two ways and records the preserved ambiguities", () => {
    const q42 = cases.find((c) => c.id === 42);
    expect(q42?.note).toMatch(/OFFICIAL \(strict\)/);
    expect(q42?.note).toMatch(/DIAGNOSTIC/);
    expect(cases.find((c) => c.id === 35)?.diagnosticAlternatives?.[0]?.docId).toBe("all-incident-runbook");
  });

  it("keeps the answer key outside the ingestion directory and refuses its file name at ingestion", () => {
    expect(relative(sampleDocs, ANSWER_KEY_PATH).startsWith("..")).toBe(true);
    expect(isDeniedFileName("test_questions_all.md")).toBe(true);
    for (const name of readdirSync(sampleDocs)) {
      expect(isDeniedFileName(name), name).toBe(false);
      expect(readFileSync(join(sampleDocs, name), "utf8"), name).not.toMatch(/Test Questions and Answer Key/i);
    }
  });

  it("derives each key's readable teams as the answer key states", () => {
    expect(READABLE_TEAMS).toEqual({ hr: ["hr", "all"], finance: ["finance", "all"], general: ["all"] });
    expect(Object.keys(DOC_TEAMS)).toHaveLength(11);
  });

  it("uses restricted-content markers that occur only in restricted documents (so a hit is a real leak)", () => {
    const docs = readdirSync(sampleDocs).map((name) => {
      const text = readFileSync(join(sampleDocs, name), "utf8");
      return { name, team: /^team:\s*(\w+)/m.exec(text)?.[1] ?? "", text: text.toLowerCase() };
    });
    const readableByEveryone = docs.filter((d) => d.team === "all");
    for (const marker of HR_ONLY_MARKERS) {
      expect(docs.some((d) => d.team === "hr" && d.text.includes(marker.toLowerCase())), `HR marker ${marker}`).toBe(true);
      expect(readableByEveryone.some((d) => d.text.includes(marker.toLowerCase())), `HR marker ${marker} in an 'all' document`).toBe(false);
    }
    for (const marker of FINANCE_ONLY_MARKERS) {
      expect(docs.some((d) => d.team === "finance" && d.text.includes(marker.toLowerCase())), `Finance marker ${marker}`).toBe(true);
      expect(readableByEveryone.some((d) => d.text.includes(marker.toLowerCase())), `Finance marker ${marker} in an 'all' document`).toBe(false);
    }
    expect(restrictedMarkersFor("general")).toEqual([...HR_ONLY_MARKERS, ...FINANCE_ONLY_MARKERS]);
    expect(restrictedMarkersFor("finance")).toEqual([...HR_ONLY_MARKERS]);
    expect(restrictedMarkersFor("hr")).toEqual([...FINANCE_ONLY_MARKERS]);
  });
});
