import { assertAccessScope, type AccessScope } from "../auth/access-scope.js";
import type { AuditLogger } from "../audit/audit.types.js";
import {
  toEvidenceItems,
  toSourceRefs,
  type Citation,
  type EvidenceItem,
  type SourceRef,
} from "../knowledge/evidence.js";
import type { AnswerGenerator, AnswerOutcome } from "./answer-generator.js";

/** What the REST contract says about the answer. `text` is null unless status is "generated". */
export interface AskAnswer {
  status: "generated" | "refused";
  text: string | null;
  /** Sources the ANSWER relies on, taken from retrieved passages. Always empty for a refusal. */
  citations: Citation[];
  /** Set for a refusal, null otherwise. */
  message: string | null;
}

export interface AskResult {
  question: string;
  answer: AskAnswer;
  evidence: {
    /**
     * "retrieved": the passages the answer rests on. "none_found": no sufficient evidence was
     * established (refusals always report this and an empty list, whatever was retrieved).
     */
    status: "retrieved" | "none_found";
    items: EvidenceItem[];
  };
  /** Distinct documents behind the evidence. */
  sources: SourceRef[];
}

export interface AskServiceDeps {
  generator: AnswerGenerator;
  audit: AuditLogger;
}

/**
 * The single refusal text. Identical whether the information does not exist, exists but is not
 * accessible to the caller, or cannot be established from authorized evidence.
 */
export const REFUSAL_MESSAGE = "I don't know based on the available knowledge.";

/**
 * POST /ask, independent of Fastify: run the answer generator with the authenticated scope and
 * shape its outcome into the REST contract. It writes no answer text itself.
 */
export class AskService {
  constructor(private readonly deps: AskServiceDeps) {}

  async ask(scope: AccessScope, question: string): Promise<AskResult> {
    assertAccessScope(scope);
    const started = performance.now();
    try {
      const outcome = await this.deps.generator.generate({ scope, question });
      const result = toAskResult(question, outcome);
      // One event per request, with a controlled outcome: a generated answer is "success", a
      // refusal is "refused" (no reason recorded), and a failure is "error" (below).
      await this.deps.audit.record({
        operation: "ask",
        outcome: result.answer.status === "generated" ? "success" : "refused",
        team: scope.team,
        latencyMs: performance.now() - started,
      });
      return result;
    } catch (error) {
      await this.deps.audit.record({ operation: "ask", outcome: "error", team: scope.team, latencyMs: performance.now() - started });
      throw error;
    }
  }
}

function toAskResult(question: string, outcome: AnswerOutcome): AskResult {
  if (outcome.status === "refused") {
    // Identical for every refusal reason, so nothing distinguishes "missing" from "restricted".
    return {
      question,
      answer: { status: "refused", text: null, citations: [], message: REFUSAL_MESSAGE },
      evidence: { status: "none_found", items: [] },
      sources: [],
    };
  }

  // Defence in depth for any AnswerGenerator implementation: a citation must be backed by evidence.
  for (const citation of outcome.citations) {
    const backed = outcome.evidence.some((c) => c.docId === citation.documentId && c.sectionId === citation.sectionId);
    if (!backed) throw new Error("answer cites a source that is not in its evidence");
  }
  if (outcome.text.trim() === "" || outcome.citations.length === 0) throw new Error("generated answer has no text or no citations");

  const items = toEvidenceItems(outcome.evidence);
  return {
    question,
    answer: { status: "generated", text: outcome.text, citations: outcome.citations, message: null },
    evidence: { status: "retrieved", items },
    sources: toSourceRefs(items),
  };
}
