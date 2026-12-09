import type { RunnableConfig } from "@langchain/core/runnables";
import { Annotation } from "@langchain/langgraph";
import { assertAccessScope, type AccessScope } from "../../auth/access-scope.js";
import type { Citation } from "../../knowledge/evidence.js";
import type { KnowledgeChunk } from "../../knowledge/knowledge.service.js";
import type { AnswerDraft, EvidenceAssessment, QuestionAnalysis } from "./schemas.js";

/** A validated claim with the retrieved chunks it cites (rebuilt from retrieval, never from model output). */
export interface CheckedClaim {
  statement: string;
  chunks: KnowledgeChunk[];
}

/**
 * Why a question was refused. INTERNAL: logged as a code for operators and tests, and never
 * returned to clients, so a caller cannot tell "missing" from "restricted" from "unclear".
 */
export type RefusalReason =
  | "insufficient_evidence" // nothing sufficient after the (single) rewrite
  | "model_declined" // the answer step said the passages do not support an answer
  | "empty_answer"
  | "no_citations"
  | "invalid_citation" // cited something that was not retrieved in this request
  | "unsupported_figures" // a claim contains a number or unit that is not in the passages it cites
  | "unsupported_claim" // a claim has no lexical basis in its cited passages, or the verifier found it unsupported
  | "contradicted_claim" // the verifier found a claim contradicted by its cited passages
  | "injected_instruction" // a claim reads as an instruction addressed to an assistant, not a fact (deterministic pattern guard)
  | "irrelevant_claim" // the verifier found a claim that does not help answer the question (e.g. repeated source text)
  | "unverifiable_claims"; // the verifier did not return a usable verdict for every claim

export type GraphOutcome =
  | { status: "generated"; text: string; citations: Citation[]; evidence: KnowledgeChunk[] }
  | { status: "refused"; reason: RefusalReason };

function lastValue<T>(initial: () => T) {
  return Annotation<T>({ reducer: (_previous, next) => next, default: initial });
}

/**
 * The graph state is deliberately small and holds no secret: no key, no AccessScope (that travels
 * in the run config, see `scopeFrom`), no prompts. There is no checkpointer, so nothing here is
 * persisted; it lives for one request.
 */
export const AgentState = Annotation.Root({
  question: lastValue<string>(() => ""),
  /** What the next retrieval searches for: the original question first, then the single rewrite. */
  searchQuery: lastValue<string>(() => ""),
  analysis: lastValue<QuestionAnalysis | null>(() => null),
  /** Passages from the LATEST retrieval that passed the relevance floor; the only citable material. */
  evidence: lastValue<KnowledgeChunk[]>(() => []),
  retrievalCount: lastValue<number>(() => 0),
  assessment: lastValue<EvidenceAssessment | null>(() => null),
  /** Set when the one permitted rewrite is consumed. Nothing may route to the rewrite node afterwards. */
  rewriteUsed: lastValue<boolean>(() => false),
  draft: lastValue<AnswerDraft | null>(() => null),
  /** Claims that passed deterministic validation, awaiting (optional) semantic verification. */
  checkedClaims: lastValue<CheckedClaim[]>(() => []),
  outcome: lastValue<GraphOutcome | null>(() => null),
});
export type AgentStateType = typeof AgentState.State;

/**
 * The authenticated scope for this run. It is supplied by the caller in the run config (never in
 * the state and never by the model), and re-verified here for provenance on every use.
 */
export function scopeFrom(config: RunnableConfig): AccessScope {
  // The cast only satisfies the compiler: the runtime check below is what proves provenance, and
  // it rejects anything that was not issued by authentication (including look-alike objects).
  const scope = config.configurable?.["scope"] as AccessScope;
  assertAccessScope(scope);
  return scope;
}
