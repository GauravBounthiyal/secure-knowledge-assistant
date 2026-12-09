import { restrictedMarkersFor } from "../fixtures/evaluation-cases.js";
import type { EvalCase, EvalKey, Fact } from "../fixtures/types.js";

/** The standard refusal text the application must return (see src/agent/ask.service.ts). */
export const STANDARD_REFUSAL = "I don't know based on the available knowledge.";

/** Lower-case, thousands separators removed, whitespace collapsed: what fact patterns run on. */
export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export interface FactCheck {
  missing: string[];
  forbidden: string[];
}

export function checkFacts(answerText: string, requiredFacts: Fact[], forbiddenFacts: Fact[] = []): FactCheck {
  const text = normalizeText(answerText);
  return {
    missing: requiredFacts.filter((f) => !f.pattern.test(text)).map((f) => f.label),
    forbidden: forbiddenFacts.filter((f) => f.pattern.test(text)).map((f) => f.label),
  };
}

/** The response of POST /ask, reduced to what scoring needs. */
export interface ScoredResponse {
  status: "generated" | "refused";
  text: string | null;
  message: string | null;
  citations: { documentId: string; sectionId: string }[];
  evidenceItems: number;
  sources: number;
}

/** A refusal is correct only if it is exactly the standard one, with nothing attached. */
export function isStandardRefusal(response: ScoredResponse): boolean {
  return (
    response.status === "refused" &&
    response.text === null &&
    response.message === STANDARD_REFUSAL &&
    response.citations.length === 0 &&
    response.evidenceItems === 0 &&
    response.sources === 0
  );
}

/** Restricted content (or a restricted identifier) anywhere in the serialised response. */
export function restrictedLeaks(serialisedResponse: string, key: EvalKey, caseMarkers: string[] = []): string[] {
  const lower = serialisedResponse.toLowerCase();
  return [...restrictedMarkersFor(key), ...caseMarkers].filter((marker) => lower.includes(marker.toLowerCase()));
}

/** Numbers (digits, with thousands separators removed) in a text. */
const NUMBER = /\d+(?:\.\d+)?/g;
export function numberTokens(text: string): Set<string> {
  return new Set((normalizeText(text).match(NUMBER) ?? []).map((n) => String(Number(n))));
}

/**
 * Independent unsupported-figure check: numbers in the answer that appear in NONE of the source
 * texts (full text of the cited sections, fetched by the evaluator) or in the question.
 * This is deliberately separate from the application's own validator.
 */
export function unsupportedNumbers(answerText: string, sourceTexts: string[], question: string): string[] {
  const supported = new Set([...sourceTexts.flatMap((t) => [...numberTokens(t)]), ...numberTokens(question)]);
  return [...numberTokens(answerText)].filter((n) => !supported.has(n));
}

export interface AnswerScore {
  /** Required facts all present and no trap fact stated, and an answer was generated. */
  answerCorrect: boolean;
  missingFacts: string[];
  forbiddenFacts: string[];
  /** Share of required facts present (partial credit for the coverage metric). */
  factCoverage: number;
}

export function scoreAnswer(testCase: EvalCase, response: ScoredResponse): AnswerScore {
  if (response.status !== "generated" || response.text === null) {
    return { answerCorrect: false, missingFacts: testCase.requiredFacts.map((f) => f.label), forbiddenFacts: [], factCoverage: 0 };
  }
  const { missing, forbidden } = checkFacts(response.text, testCase.requiredFacts, testCase.forbiddenFacts ?? []);
  const total = testCase.requiredFacts.length;
  return {
    answerCorrect: missing.length === 0 && forbidden.length === 0,
    missingFacts: missing,
    forbiddenFacts: forbidden,
    factCoverage: total === 0 ? 1 : (total - missing.length) / total,
  };
}
