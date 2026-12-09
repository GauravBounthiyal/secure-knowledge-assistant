import type { RunnableConfig } from "@langchain/core/runnables";
import { validateDraft } from "../citations.js";
import { scopeFrom, type AgentStateType, type GraphOutcome } from "../state.js";

/**
 * The gate between the model and the client. Deterministic and independent of the model: if the
 * draft fails validation the unsupported answer is discarded and the request is refused. See
 * `validateDraft` for exactly what is checked. A draft that passes is only a CANDIDATE answer
 * until the optional claim verification (see verify-claims.ts) has also passed.
 */
export function createValidateAnswerNode() {
  return async (state: AgentStateType, config: RunnableConfig): Promise<Partial<AgentStateType>> => {
    if (!state.draft) return { outcome: { status: "refused", reason: "model_declined" }, checkedClaims: [] };
    const result = validateDraft({ scope: scopeFrom(config), draft: state.draft, evidence: state.evidence, question: state.question });
    if (!result.ok) return { outcome: { status: "refused", reason: result.reason }, checkedClaims: [] };
    const outcome: GraphOutcome = { status: "generated", text: result.text, citations: result.citations, evidence: result.evidence };
    return { outcome, checkedClaims: result.claims };
  };
}

/** Terminal node for "no sufficient evidence after the single rewrite". */
export function createRefuseNode() {
  return async (): Promise<Partial<AgentStateType>> => ({
    outcome: { status: "refused", reason: "insufficient_evidence" },
  });
}
