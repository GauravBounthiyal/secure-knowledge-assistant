import type { z } from "zod";
import {
  answerDraftSchema,
  claimVerificationSchema,
  evidenceAssessmentSchema,
  queryRewriteSchema,
  questionAnalysisSchema,
  type AnswerDraft,
  type EvidenceAssessment,
  type QuestionAnalysis,
} from "../../src/agent/graph/schemas.js";
import { LlmError, type LlmProvider, type LlmRequest } from "../../src/llm/llm.types.js";

export type StepKind = "analysis" | "assessment" | "rewrite" | "answer" | "verification";

/**
 * What a step returns: a fixed value, a list consumed one call at a time (the last repeats), or a
 * function of the request. Whatever it returns is validated by the real schema, so deliberately
 * malformed values can be scripted too.
 */
export type Script = ((request: LlmRequest, callNumber: number) => unknown) | object | string | number | boolean | null;

export type LlmScripts = { [K in StepKind]?: Script };

const SCHEMAS: [StepKind, z.ZodType][] = [
  ["analysis", questionAnalysisSchema],
  ["assessment", evidenceAssessmentSchema],
  ["rewrite", queryRewriteSchema],
  ["answer", answerDraftSchema],
  ["verification", claimVerificationSchema],
];

export interface RecordedCall {
  kind: StepKind;
  request: LlmRequest;
}

/**
 * A deterministic LlmProvider. Each structured call is routed by the identity of the Zod schema
 * the agent passes, so scripts say "what the assessor returns", not "what call number 3 returns".
 * Whatever a script returns goes through the REAL schema, like a real provider's output would:
 * a malformed script value becomes an `invalid_response` error. A step with no script throws, so a
 * graph that takes an unexpected route fails loudly.
 */
export class ScriptedLlm implements LlmProvider {
  readonly name = "scripted";
  readonly model = "scripted-model";
  readonly calls: RecordedCall[] = [];

  constructor(private readonly scripts: LlmScripts) {}

  count(kind: StepKind): number {
    return this.calls.filter((c) => c.kind === kind).length;
  }

  requestsOf(kind: StepKind): LlmRequest[] {
    return this.calls.filter((c) => c.kind === kind).map((c) => c.request);
  }

  async generateText(): Promise<string> {
    throw new Error("the agent must only use structured generation");
  }

  async generateStructured<T>(request: LlmRequest, schema: z.ZodType<T>): Promise<T> {
    const kind = SCHEMAS.find(([, candidate]) => candidate === schema)?.[0];
    if (!kind) throw new Error("unknown schema passed to the LLM");
    const callNumber = this.count(kind);
    this.calls.push({ kind, request });

    // The verifier defaults to "every claim is supported", so the many tests that are not about
    // verification need not script it. Scripting it (or null, to make it malformed) overrides this.
    const scripted = this.scripts[kind];
    const script = scripted !== undefined ? scripted : kind === "verification" ? allSupported : undefined;
    if (script === undefined) throw new Error(`unexpected LLM call: ${kind}`);
    let value: unknown;
    if (typeof script === "function") {
      value = await script(request, callNumber);
    } else if (Array.isArray(script)) {
      value = script[Math.min(callNumber, script.length - 1)];
    } else {
      value = script;
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new LlmError("invalid_response", false);
    return parsed.data;
  }
}

/** Default verifier: claim numbers are read back out of the prompt, and all are "supported". */
const allSupported = (request: LlmRequest) => ({
  verdicts: [...new Set([...request.prompt.matchAll(/^CLAIM (\d+):$/gm)].map((m) => Number(m[1])))].map((claim) => ({ claim, verdict: "supported" })),
});

export const supportedClaims = (count: number) => ({ verdicts: Array.from({ length: count }, (_, i) => ({ claim: i + 1, verdict: "supported" })) });
export const verdicts = (...values: ("supported" | "unsupported" | "contradicted" | "irrelevant")[]) => ({ verdicts: values.map((verdict, i) => ({ claim: i + 1, verdict })) });

export const analysis = (overrides: Partial<QuestionAnalysis> = {}): QuestionAnalysis => ({
  requestedInformation: "The fact the user asks about",
  keyDetails: [],
  ...overrides,
});
export const sufficient = (reason = "The passage states the fact directly."): EvidenceAssessment => ({ sufficient: true, reason });
export const insufficient = (reason = "The passages do not state the requested fact."): EvidenceAssessment => ({ sufficient: false, reason });
/** One claim (the text) citing the given passages. For several claims, use `claims`. */
export const answer = (text: string, ...citations: [string, string][]): AnswerDraft => ({
  canAnswer: true,
  claims: [{ statement: text, citations: citations.map(([documentId, sectionId]) => ({ documentId, sectionId })) }],
});
export const claims = (...items: [string, ...[string, string][]][]): AnswerDraft => ({
  canAnswer: true,
  claims: items.map(([statement, ...cited]) => ({ statement, citations: cited.map(([documentId, sectionId]) => ({ documentId, sectionId })) })),
});
export const cannotAnswer = (): AnswerDraft => ({ canAnswer: false, claims: [] });

/** The question text the agent put in a prompt (between its delimiters), however the nonce is chosen. */
export function questionOf(request: LlmRequest): string {
  return /\[\[BEGIN QUESTION \w+\]\]\n([\s\S]*?)\n\[\[END QUESTION/.exec(request.prompt)?.[1] ?? "";
}
