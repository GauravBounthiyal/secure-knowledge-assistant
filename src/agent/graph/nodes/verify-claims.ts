import type { RunnableConfig } from "@langchain/core/runnables";
import { claimVerificationPrompt } from "../../prompts/claim-verification.prompt.js";
import { withSignal, type AgentDeps } from "../deps.js";
import { claimVerificationSchema } from "../schemas.js";
import type { AgentStateType, GraphOutcome } from "../state.js";

/**
 * Structured claim/evidence checking. A second model call judges each claim against ONLY the
 * passages that claim cites AND against the user's question (is the claim stated by the passages,
 * and does it help answer the question?). The answer survives only if EVERY claim is "supported":
 * one unsupported, contradicted or irrelevant claim, a missing verdict, a duplicate or an out-of-range claim
 * number refuses the whole answer (a partial answer to a question that needs all of its parts
 * would be misleading, so no claim is dropped to rescue the rest).
 *
 * The verifier is a safeguard that can only REMOVE an answer. It cannot add a claim, a citation
 * or evidence: the returned answer is still the validated one.
 */
export function createVerifyClaimsNode(deps: AgentDeps) {
  return async (state: AgentStateType, config: RunnableConfig): Promise<Partial<AgentStateType>> => {
    const claims = state.checkedClaims;
    if (state.outcome?.status !== "generated" || claims.length === 0) return {};

    const prompt = claimVerificationPrompt({ claims, question: state.question, nonce: deps.createNonce() });
    const { verdicts } = await deps.llm.generateStructured(withSignal(prompt, config), claimVerificationSchema);

    const byClaim = new Map<number, string>();
    for (const { claim, verdict } of verdicts) {
      if (claim > claims.length || byClaim.has(claim)) return refuse("unverifiable_claims");
      byClaim.set(claim, verdict);
    }
    if (byClaim.size !== claims.length) return refuse("unverifiable_claims");

    const all = [...byClaim.values()];
    if (all.includes("contradicted")) return refuse("contradicted_claim");
    if (all.includes("unsupported")) return refuse("unsupported_claim");
    // Supported by the passages but not an answer to the question (for example text repeated from a source).
    if (all.includes("irrelevant")) return refuse("irrelevant_claim");
    if (all.some((verdict) => verdict !== "supported")) return refuse("unsupported_claim"); // fail closed on anything else
    return {};
  };
}

function refuse(reason: Extract<GraphOutcome, { status: "refused" }>["reason"]): Partial<AgentStateType> {
  return { outcome: { status: "refused", reason } };
}
