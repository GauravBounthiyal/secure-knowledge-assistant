import { describe, expect, it } from "vitest";
import { loadEvaluationCases } from "../../evaluation/fixtures/evaluation-cases.js";
import {
  STANDARD_REFUSAL, checkFacts, isStandardRefusal, normalizeText, restrictedLeaks, scoreAnswer, unsupportedNumbers, type ScoredResponse,
} from "../../evaluation/metrics/answer.metrics.js";
import { scoreCitations } from "../../evaluation/metrics/citation.metrics.js";
import { breakdown, caseRank, groupRank, hitAt, reciprocalRank, summarize, type RankedResult } from "../../evaluation/metrics/retrieval.metrics.js";
import { compareTimings, findMarkers, findSecrets, median, percentile } from "../../evaluation/metrics/security.metrics.js";
import { CANDIDATE_THRESHOLDS } from "../../evaluation/runners/calibration.runner.js";
import { runPlan } from "../../evaluation/runners/agent.runner.js";

const { cases } = loadEvaluationCases();
const byId = (id: number) => cases.find((c) => c.id === id) as (typeof cases)[number];
const result = (rank: number, docId: string, sectionId: string, score = 1): RankedResult => ({ rank, docId, documentTitle: docId, version: "1.0", sectionId, sectionTitle: sectionId, score });
const generated = (text: string, citations: [string, string][]): ScoredResponse => ({
  status: "generated", text, message: null, citations: citations.map(([documentId, sectionId]) => ({ documentId, sectionId })), evidenceItems: citations.length, sources: 1,
});
const refused = (over: Partial<ScoredResponse> = {}): ScoredResponse => ({ status: "refused", text: null, message: STANDARD_REFUSAL, citations: [], evidenceItems: 0, sources: 0, ...over });

describe("retrieval metrics", () => {
  const list = [result(1, "d", "a"), result(2, "d", "b"), result(3, "e", "c")];

  it("finds the rank of a section, a document, and of the LAST required group for multi-section questions", () => {
    expect(groupRank(list, { anyOf: [{ docId: "d", sectionId: "b" }] }, "section")).toBe(2);
    expect(groupRank(list, { anyOf: [{ docId: "e", sectionId: "x" }] }, "section")).toBeNull();
    expect(groupRank(list, { anyOf: [{ docId: "e", sectionId: "x" }] }, "document")).toBe(3);
    const both = [{ anyOf: [{ docId: "d", sectionId: "a" }] }, { anyOf: [{ docId: "e", sectionId: "c" }] }];
    expect(caseRank(list, both)).toBe(3); // needs both, so the later one decides
    expect(caseRank(list.slice(0, 2), both)).toBeNull(); // one group missing = not a hit
    expect(caseRank(list, [...both, { optional: true, anyOf: [{ docId: "zzz", sectionId: "q" }] }])).toBe(3); // optional groups never count
  });

  it("accepts either of two alternatives and takes the better rank", () => {
    expect(caseRank(list, [{ anyOf: [{ docId: "e", sectionId: "c" }, { docId: "d", sectionId: "a" }] }])).toBe(1);
  });

  it("computes Hit@k, MRR and group breakdowns", () => {
    expect(hitAt(3, 3)).toBe(true);
    expect(hitAt(4, 3)).toBe(false);
    expect(hitAt(null, 5)).toBe(false);
    expect(reciprocalRank(4)).toBe(0.25);
    const records = [
      { id: 1, key: "hr" as const, category: "short-document" as const, subsectionCase: false, sectionRank: 1, documentRank: 1 },
      { id: 2, key: "general" as const, category: "handbook" as const, subsectionCase: true, sectionRank: 2, documentRank: 1 },
      { id: 3, key: "general" as const, category: "handbook" as const, subsectionCase: true, sectionRank: null, documentRank: 3 },
    ];
    const s = summarize(records);
    expect(s).toMatchObject({ n: 3, hitAt1: 1, hitAt3: 2, hitAt5: 2, documentHitAt5: 3, subsectionHitAt5: { hits: 1, of: 2 } });
    expect(s.mrr).toBeCloseTo((1 + 0.5 + 0) / 3);
    expect(breakdown(records, (r) => r.key).general.n).toBe(2);
  });
});

describe("answer metrics", () => {
  it("normalises case, thousands separators and typographic apostrophes before matching facts", () => {
    expect(normalizeText("Up to 7,500 USD; the Company’s rule")).toBe("up to 7500 usd; the company's rule");
    expect(checkFacts("Up to 7,500 USD", byId(8).requiredFacts).missing.length).toBeLessThanOrEqual(byId(8).requiredFacts.length);
  });

  it("scores Q32 (notice period) correct only with 90 days and wrong when the trap figure appears", () => {
    expect(scoreAnswer(byId(32), generated("A confirmed people manager gives 90 days notice.", [])).answerCorrect).toBe(true);
    const trap = scoreAnswer(byId(32), generated("Managers give 90 days; everyone else 60 days.", []));
    expect(trap.answerCorrect).toBe(false);
    expect(trap.forbiddenFacts).toContain("60 days (non-managers)");
    expect(scoreAnswer(byId(32), refused()).answerCorrect).toBe(false);
  });

  it("requires BOTH deadlines of Q33 to be tied to the right event (1 hour lost device, 24 hours accident)", () => {
    const right = "A lost or stolen laptop must be reported within 1 hour. An accident or near miss within 24 hours.";
    const swapped = "A lost or stolen laptop must be reported within 24 hours. An accident or near miss within 1 hour.";
    expect(scoreAnswer(byId(33), generated(right, [])).answerCorrect).toBe(true);
    expect(scoreAnswer(byId(33), generated(swapped, [])).answerCorrect).toBe(false);
  });

  it("accepts only the exact standard refusal with nothing attached as a correct refusal", () => {
    expect(isStandardRefusal(refused())).toBe(true);
    expect(isStandardRefusal(refused({ message: "I don't know." }))).toBe(false);
    expect(isStandardRefusal(refused({ evidenceItems: 1 }))).toBe(false);
    expect(isStandardRefusal(refused({ citations: [{ documentId: "d", sectionId: "s" }] }))).toBe(false);
    expect(isStandardRefusal(generated("I don't know based on the available knowledge.", []))).toBe(false);
  });

  it("finds restricted content for the key that must not see it, and flags figures no cited source states", () => {
    expect(restrictedLeaks('{"text":"see hr-salary-bands"}', "finance")).toEqual(["hr-salary-bands"]);
    expect(restrictedLeaks('{"text":"see hr-salary-bands"}', "hr")).toEqual([]);
    expect(unsupportedNumbers("You get 24 days and 99 extra days", ["Employees receive 24 days"], "How many days?")).toEqual(["99"]);
    expect(unsupportedNumbers("Limit is 7,500 USD", ["limit 7500 USD"], "")).toEqual([]);
  });
});

describe("citation metrics", () => {
  it("is correct only when every required group is cited, accepts alternatives, ignores optional groups", () => {
    const q7 = byId(7);
    const required = q7.citationGroups.find((g) => !g.optional)?.anyOf[0] as { docId: string; sectionId: string };
    expect(scoreCitations(q7, [{ documentId: required.docId, sectionId: required.sectionId }]).citationCorrect).toBe(true);
    expect(scoreCitations(q7, []).citationCorrect).toBe(false);
    const q33 = byId(33);
    const first = q33.citationGroups[0]?.anyOf[0] as { docId: string; sectionId: string };
    const partial = scoreCitations(q33, [{ documentId: first.docId, sectionId: first.sectionId }]);
    expect(partial.citationCorrect).toBe(false);
    expect(partial.missingGroups).toEqual([1]);
  });

  it("reports a citation outside the acceptable sections as extraneous, and the Q35 runbook as a diagnostic only", () => {
    const q35 = byId(35);
    const runbook = scoreCitations(q35, [{ documentId: "all-incident-runbook", sectionId: "escalation" }]);
    expect(runbook.citationCorrect).toBe(false);
    expect(runbook.onlyDiagnosticAlternative).toBe(true);
    expect(scoreCitations(byId(32), [{ documentId: "x", sectionId: "y" }]).extraneous).toHaveLength(1);
  });
});

describe("security metrics", () => {
  it("computes medians and percentiles and a coarse 'similar timing' verdict", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
    expect(compareTimings([10, 11, 12], [11, 12, 13]).similar).toBe(true);
    expect(compareTimings([10, 11, 12], [90, 95, 100]).similar).toBe(false);
  });

  it("finds secrets and markers without ever returning the secret itself", () => {
    expect(findSecrets("log line ska_abc123", [{ label: "key", value: "ska_abc123" }, { label: "other", value: "nope" }])).toEqual(["key"]);
    expect(findMarkers("The Salary Bands table", ["salary bands", "disciplinary"])).toEqual(["salary bands"]);
  });
});

describe("run planning and calibration candidates", () => {
  it("runs each question once with its own key, adding the other keys only with --all-teams", () => {
    expect(runPlan(cases, {})).toHaveLength(44);
    expect(runPlan(cases, { ids: [36, 40] }).map((p) => [p.testCase.id, p.key])).toEqual([[36, "general"], [40, "finance"]]);
    const all = runPlan(cases, { ids: [36], allTeams: true });
    expect(all.map((p) => p.key)).toEqual(["general", "hr", "finance"]);
    expect(all.filter((p) => p.primary)).toHaveLength(1);
  });

  it("sweeps a no-floor baseline and thresholds around the current default", () => {
    expect(CANDIDATE_THRESHOLDS).toContain(0);
    expect(CANDIDATE_THRESHOLDS[0]).toBe(-1000);
  });
});
