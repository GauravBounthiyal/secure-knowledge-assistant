import type { RunnableConfig } from "@langchain/core/runnables";
import { evidenceAssessmentPrompt } from "../../prompts/evidence-assessment.prompt.js";
import { withSignal, type AgentDeps } from "../deps.js";
import { evidenceAssessmentSchema, type EvidenceAssessment } from "../schemas.js";
import type { AgentStateType } from "../state.js";

/**
 * Decides whether the evidence can answer the exact question. Three signals, any one of which
 * can say "insufficient" and none of which alone says "sufficient":
 *   1. Availability: no passage cleared the relevance floor -> insufficient, with no LLM call.
 *   2. Retrieval quality: only passages above the floor are shown to the model at all.
 *   3. The LLM's judgement of relevance, directness, detail and contradiction.
 * A non-empty retrieval is never treated as sufficient on its own: the cross-encoder returns
 * its least-bad candidates even for unrelated questions.
 */
export function createAssessEvidenceNode(deps: AgentDeps) {
  return async (state: AgentStateType, config: RunnableConfig): Promise<Partial<AgentStateType>> => {
    if (state.evidence.length === 0) {
      const assessment: EvidenceAssessment = { sufficient: false, reason: "No retrieved passage was relevant enough." };
      return { assessment };
    }
    if (!state.analysis) throw new Error("assess_evidence ran before analyze_question"); // graph wiring bug

    const prompt = evidenceAssessmentPrompt({
      question: state.question,
      analysis: state.analysis,
      chunks: state.evidence,
      nonce: deps.createNonce(),
    });
    const assessment = await deps.llm.generateStructured(withSignal(prompt, config), evidenceAssessmentSchema);
    return { assessment };
  };
}
