import type { RunnableConfig } from "@langchain/core/runnables";
import { answerGenerationPrompt } from "../../prompts/answer-generation.prompt.js";
import { withSignal, type AgentDeps } from "../deps.js";
import { answerDraftSchema } from "../schemas.js";
import type { AgentStateType } from "../state.js";

/**
 * Asks the model for a grounded DRAFT from the retrieved passages only. The draft is not an
 * answer yet: validate_answer decides whether any of it may be returned.
 */
export function createGenerateAnswerNode(deps: AgentDeps) {
  return async (state: AgentStateType, config: RunnableConfig): Promise<Partial<AgentStateType>> => {
    if (!state.analysis) throw new Error("generate_answer ran before analyze_question");
    const prompt = answerGenerationPrompt({
      question: state.question,
      analysis: state.analysis,
      chunks: state.evidence,
      nonce: deps.createNonce(),
    });
    const draft = await deps.llm.generateStructured(withSignal(prompt, config), answerDraftSchema);
    return { draft };
  };
}
