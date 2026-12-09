import type { RunnableConfig } from "@langchain/core/runnables";
import { queryRewritePrompt } from "../../prompts/query-rewrite.prompt.js";
import { withSignal, type AgentDeps } from "../deps.js";
import { queryRewriteSchema } from "../schemas.js";
import type { AgentStateType } from "../state.js";

/**
 * Produces the one permitted rewrite. It is only reachable while `rewriteUsed` is false (see
 * routing.ts) and sets it, so it cannot run twice. The output is a plain search string: it cannot
 * carry a team or scope, and retrieval applies the same authenticated scope regardless of what
 * the string says.
 */
export function createRewriteQueryNode(deps: AgentDeps) {
  return async (state: AgentStateType, config: RunnableConfig): Promise<Partial<AgentStateType>> => {
    if (state.rewriteUsed) throw new Error("rewrite_query reached twice"); // unreachable by construction
    if (!state.analysis) throw new Error("rewrite_query ran before analyze_question");

    const prompt = queryRewritePrompt({
      question: state.question,
      analysis: state.analysis,
      assessmentReason: state.assessment?.reason ?? "No sufficient evidence was found.",
      chunks: state.evidence,
      nonce: deps.createNonce(),
    });
    const { query } = await deps.llm.generateStructured(withSignal(prompt, config), queryRewriteSchema);
    return { searchQuery: query, rewriteUsed: true };
  };
}
