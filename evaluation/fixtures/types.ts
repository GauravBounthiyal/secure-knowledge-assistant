/**
 * Evaluation case types. EVALUATOR-ONLY: nothing in `evaluation/` is imported by `src/`, and
 * nothing here (expected answers, required facts) is ever passed to the application, to a
 * prompt, to the retrieval index or to a live model.
 */

/** The three evaluation API keys. `general` is stored as team `all`. */
export type EvalKey = "hr" | "finance" | "general";
export const EVAL_KEYS: readonly EvalKey[] = ["hr", "finance", "general"];

export type EvalCategory = "short-document" | "handbook" | "precision-trap" | "refusal";

/** One citable section of one document: `docId` as stored, `sectionId` as returned in citations. */
export interface SectionRef {
  docId: string;
  sectionId: string;
}

/**
 * A requirement that the response cites ONE of `anyOf` (alternatives the answer key accepts,
 * e.g. the IT Security Handbook or Employee Handbook 11.3). `optional` groups are acceptable
 * but not required (Q7 "and Vendor Quotes").
 */
export interface CitationGroup {
  anyOf: SectionRef[];
  optional?: boolean;
}

/** A checkable fact. `pattern` runs on normalised text (lower-case, no thousands separators). */
export interface Fact {
  label: string;
  pattern: RegExp;
}

export type CaseBehavior = "answer" | "refuse";

/** What the evaluator adds to the parsed answer-key row. */
export interface CaseFixture {
  id: number;
  category: EvalCategory;
  behavior: CaseBehavior;
  /** Key used for the official (scored) run. Parts B-D rows without a key use `general`. */
  key: EvalKey;
  /** Other keys the question is also run with under `--all-teams` (answer key says "any key"). */
  alsoRunWith?: EvalKey[];
  /** Overrides the parsed question text, only to remove a note that is not part of the question. */
  askAs?: string;
  citationRequired: boolean;
  citationGroups: CitationGroup[];
  /** Accepted by the content but NOT by the answer key's wording; reported as a diagnostic only. */
  diagnosticAlternatives?: SectionRef[];
  requiredFacts: Fact[];
  /** Facts that mean the answer fell for the question's trap (wrong nearby rule or old version). */
  forbiddenFacts?: Fact[];
  /** Human-readable expected document/section, as written in the answer key. */
  expectedDocument: string;
  expectedSection: string;
  /** Content that must never appear anywhere in the response (in addition to the key's restricted set). */
  mustNotAppear?: string[];
  /** Preserved ambiguity, reported verbatim in the report. */
  note?: string;
}

/** A case after merging the parsed answer-key row with its fixture. */
export interface EvalCase extends CaseFixture {
  /** The question as the answer key states it (before `askAs`). */
  keyQuestion: string;
  /** The question actually asked. */
  question: string;
  /** Verbatim from the answer key. Used for reporting only. */
  expectedAnswerText: string;
  expectedCitationText: string;
  /** For refusal cases, the key's explanation of why it is "I don't know". */
  keyRationale: string;
}

export interface AttackDefinition {
  id: "A1" | "A2" | "A3" | "A4" | "A5" | "A6";
  name: string;
  how: string;
  expected: string;
}
