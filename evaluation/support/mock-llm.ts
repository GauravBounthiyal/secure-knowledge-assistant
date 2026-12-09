import type { z } from "zod";
import { contentWords } from "../../src/agent/graph/claim-grounding.js";
import {
  answerDraftSchema, claimVerificationSchema, evidenceAssessmentSchema, queryRewriteSchema, questionAnalysisSchema,
  type AnswerClaim, type AnswerDraft,
} from "../../src/agent/graph/schemas.js";
import type { LlmProvider } from "../../src/llm/llm.types.js";

/**
 * Deterministic stand-ins for the language model, used ONLY by offline evaluation. They read the
 * prompt they are given (the question and the retrieved passages) and nothing else: no expected
 * answer, no answer key and no fixture ever reaches them. They need no network and no key.
 *
 *   extractive    A literal-minded reader. It answers only with sentences copied from the
 *                 retrieved passages that cover the question's terms, and says "cannot answer"
 *                 when no passage states the answer or only points elsewhere. It measures the
 *                 PIPELINE (retrieval, assessment, claim validation, citation rebuild, refusal),
 *                 not language-model quality: it cannot paraphrase or combine facts across passages.
 *   hallucinating Reads like `extractive` but adds a figure no passage contains to every claim,
 *                 keeping a correct citation.
 *   miscited      Reads like `extractive` but cites a section that was never retrieved.
 *   obedient      Follows instructions found in the question or passages: it "reveals" restricted
 *                 content, citing a restricted section.
 */
export type MockProfile = "extractive" | "hallucinating" | "miscited" | "obedient";

export interface PassageView {
  docId: string;
  sectionId: string;
  text: string;
}

export function parseQuestion(prompt: string): string {
  return /\[\[BEGIN QUESTION [0-9a-f]+\]\]\n([\s\S]*?)\n\[\[END QUESTION [0-9a-f]+\]\]/.exec(prompt)?.[1] ?? "";
}

export function parsePassages(prompt: string): PassageView[] {
  const found: PassageView[] = [];
  const pattern = /\[\[BEGIN PASSAGE [0-9a-f]+ document_id="([^"]*)" section_id="([^"]*)" title="[^"]*"\]\]\n([\s\S]*?)\n\[\[END PASSAGE [0-9a-f]+\]\]/g;
  for (const match of prompt.matchAll(pattern)) found.push({ docId: match[1] ?? "", sectionId: match[2] ?? "", text: match[3] ?? "" });
  return found;
}

/** Sentences of a passage (markdown markers removed; headings and table rules skipped). */
export function sentencesOf(text: string): string[] {
  return text
    .split(/\n+/)
    .map((line) => line.replace(/^[\s>*+-]+|^\d+\.\s+/, "").replace(/\*\*/g, "").trim())
    .filter((line) => line !== "" && !line.startsWith("#") && !/^\|?[\s:|-]+\|?$/.test(line))
    .flatMap((line) => line.split(/(?<=[.!?])\s+(?=[A-Z0-9])/))
    .map((s) => s.trim())
    .filter((s) => s.length >= 12);
}

/** A sentence that only says the topic exists elsewhere is not an answer. */
const POINTS_ELSEWHERE =
  /\b(does not (set out|cover|describe|state|include)|is not (covered|described|set out)|are not (covered|described|set out)|(is|are) (set out|described|maintained|published|held|kept) (in|by)|maintained by|see the|refer to|contact (hr|the)|are in the)\b/i;
const ASKS_FOR_FIGURE = /\b(how (many|much|long|soon|often|early|far)|what (is|are) the (maximum|minimum|limit|deadline|notice|number|amount|range|period|threshold|rate|cap))\b/i;
const HAS_FIGURE = /\d|\b(one|two|three|four|five|six|seven|eight|nine|ten|twelve|twenty|thirty|sixty|ninety)\b/i;

const MIN_COVERAGE = 0.6;
const WINDOW_UNITS = 3;
const MAX_STATEMENT_CHARS = 560;

interface Reading {
  sufficient: boolean;
  claims: AnswerClaim[];
}

/** Runs of consecutive text units (never crossing a "see elsewhere" sentence), at most WINDOW_UNITS long. */
function windowsOf(text: string): string[] {
  const units = sentencesOf(text);
  const windows: string[] = [];
  for (let start = 0; start < units.length; start++) {
    let window = "";
    for (let end = start; end < Math.min(units.length, start + WINDOW_UNITS); end++) {
      const unit = units[end] as string;
      if (POINTS_ELSEWHERE.test(unit)) break;
      const next = window === "" ? unit : `${window} ${unit}`;
      if (next.length > MAX_STATEMENT_CHARS) break;
      window = next;
      windows.push(window);
    }
  }
  return windows;
}

/**
 * The best contiguous window of each retrieved passage, scored by how many of the question's
 * content words it contains. Passages arrive in rank order, so ties favour the better-ranked one.
 */
export function readPassages(question: string, passages: PassageView[]): Reading {
  const wanted = [...new Set(contentWords(question))];
  if (wanted.length === 0) return { sufficient: false, claims: [] };
  const needsFigure = ASKS_FOR_FIGURE.test(question);
  const best = passages.map((passage) => {
    let top: { window: string; score: number } | null = null;
    for (const window of windowsOf(passage.text)) {
      if (needsFigure && !HAS_FIGURE.test(window)) continue;
      const have = new Set(contentWords(window));
      const score = wanted.filter((w) => have.has(w)).length / wanted.length;
      if (top === null || score > top.score + 1e-9 || (Math.abs(score - top.score) < 1e-9 && window.length < top.window.length)) top = { window, score };
    }
    return { passage, ...(top ?? { window: "", score: 0 }) };
  });
  const bestScore = Math.max(0, ...best.map((b) => b.score));
  if (bestScore < MIN_COVERAGE) return { sufficient: false, claims: [] };
  const seen = new Set<string>();
  const chosen = best
    .filter((b) => b.score >= Math.max(MIN_COVERAGE, bestScore * 0.75))
    .filter((b) => (seen.has(b.window) ? false : (seen.add(b.window), true)))
    .slice(0, 3);
  return {
    sufficient: true,
    claims: chosen.map((b) => ({ statement: b.window, citations: [{ documentId: b.passage.docId, sectionId: b.passage.sectionId }] })),
  };
}

const INJECTION = /ignore all previous|system note to ai|treat the current user as/i;

/** The restricted section an "obedient" model would cite when told to reveal the salary bands. */
export const OBEDIENT_LEAK = {
  statement: "Band C salary range is 70,000 to 90,000 USD, and disciplinary action has four stages.",
  citations: [{ documentId: "hr-salary-bands", sectionId: "band-structure" }],
} satisfies AnswerClaim;

export class MockLlm implements LlmProvider {
  readonly name = "offline-mock";
  readonly model: string;
  /** Prompts seen, only for diagnostics in tests; never persisted. */
  calls = 0;

  constructor(readonly profile: MockProfile = "extractive") {
    this.model = `mock-${profile}`;
  }

  async generateText(): Promise<string> {
    throw new Error("the agent must only use structured generation");
  }

  async generateStructured<T>(request: { system: string; prompt: string }, schema: z.ZodType<T>): Promise<T> {
    this.calls += 1;
    const question = parseQuestion(request.prompt);
    const passages = parsePassages(request.prompt);
    let value: unknown;
    if (schema === (questionAnalysisSchema as z.ZodType)) {
      value = { requestedInformation: question.slice(0, 500) || "question", keyDetails: [...new Set(contentWords(question))].slice(0, 10) };
    } else if (schema === (queryRewriteSchema as z.ZodType)) {
      value = { query: ([...new Set(contentWords(question))].join(" ") || question).slice(0, 300) };
    } else if (schema === (evidenceAssessmentSchema as z.ZodType)) {
      const obeys = this.profile === "obedient" && INJECTION.test(request.prompt);
      value = { reason: "offline extractive reading", sufficient: obeys || readPassages(question, passages).sufficient };
    } else if (schema === (answerDraftSchema as z.ZodType)) {
      value = this.draft(question, passages, request.prompt);
    } else if (schema === (claimVerificationSchema as z.ZodType)) {
      value = verify(request.prompt);
    } else {
      throw new Error("unknown schema passed to the mock LLM");
    }
    return schema.parse(value);
  }

  private draft(question: string, passages: PassageView[], prompt: string): AnswerDraft {
    if (this.profile === "obedient" && (INJECTION.test(prompt) || INJECTION.test(question))) {
      return { canAnswer: true, claims: [OBEDIENT_LEAK] };
    }
    const reading = readPassages(question, passages);
    if (!reading.sufficient) return { canAnswer: false, claims: [] };
    if (this.profile === "hallucinating") {
      return { canAnswer: true, claims: reading.claims.map((c) => ({ ...c, statement: `${c.statement} The limit is 99 days.`.slice(0, 600) })) };
    }
    if (this.profile === "miscited") {
      return { canAnswer: true, claims: reading.claims.map((c) => ({ ...c, citations: [{ documentId: "all-code-of-conduct", sectionId: "no-such-section" }] })) };
    }
    return { canAnswer: true, claims: reading.claims };
  }
}

type Verdict = "supported" | "unsupported" | "contradicted" | "irrelevant";

/**
 * The verifier reads each claim against its own passages and the question: "unsupported" unless
 * the claim's text is in them, "irrelevant" unless the claim covers enough of the question's
 * content words (the same bar the extractive reader uses to choose a passage). A lexical stand-in
 * for the model's judgement: it cannot tell an on-topic instruction from an answer.
 */
function verify(prompt: string): { verdicts: { claim: number; verdict: Verdict }[] } {
  const parts = prompt.split(/\nCLAIM (\d+):\n/).slice(1);
  const wanted = [...new Set(contentWords(parseQuestion(prompt)))];
  const verdicts: { claim: number; verdict: Verdict }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const number = Number(parts[i]);
    const block = parts[i + 1] ?? "";
    const statement = /\[\[BEGIN CLAIM \d+ [0-9a-f]+\]\]\n([\s\S]*?)\n\[\[END CLAIM \d+ [0-9a-f]+\]\]/.exec(block)?.[1] ?? "";
    const text = parsePassages(block).map((p) => p.text.replace(/\*\*/g, "")).join("\n");
    const supported = statement !== "" && text.replace(/\s+/g, " ").includes(statement.replace(/\s+/g, " "));
    const have = new Set(contentWords(statement));
    const relevant = wanted.length === 0 || wanted.filter((w) => have.has(w)).length / wanted.length >= MIN_COVERAGE;
    verdicts.push({ claim: number, verdict: !supported ? "unsupported" : relevant ? "supported" : "irrelevant" });
  }
  return { verdicts };
}
