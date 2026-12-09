import type { RunnableConfig } from "@langchain/core/runnables";
import { questionAnalysisPrompt } from "../../prompts/question-analysis.prompt.js";
import { withSignal, type AgentDeps } from "../deps.js";
import { questionAnalysisSchema } from "../schemas.js";
import type { AgentStateType } from "../state.js";

/**
 * One focused LLM call that records WHAT is being asked (and the exact details to preserve). It
 * informs later prompts only: it does not change the search (the first retrieval uses the
 * original question), does not look at who is asking, and makes no authorization decision.
 */
export function createAnalyzeQuestionNode(deps: AgentDeps) {
  return async (state: AgentStateType, config: RunnableConfig): Promise<Partial<AgentStateType>> => {
    const prompt = questionAnalysisPrompt(state.question, deps.createNonce());
    const analysis = await deps.llm.generateStructured(withSignal(prompt, config), questionAnalysisSchema);
    return { analysis };
  };
}
