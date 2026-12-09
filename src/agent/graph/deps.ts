import type { RunnableConfig } from "@langchain/core/runnables";
import type { LlmProvider, LlmRequest } from "../../llm/llm.types.js";
import type { KnowledgeSearchResult, SearchKnowledgeInput } from "../../knowledge/knowledge.service.js";

/** What the graph needs from the rest of the system (all satisfied by real services or fakes). */
export interface AgentDeps {
  llm: LlmProvider;
  knowledge: { searchKnowledge(input: SearchKnowledgeInput): Promise<KnowledgeSearchResult> };
  policy: {
    /** Cross-encoder score below which a passage is never shown to the model. */
    minRelevanceScore: number;
    /** Passages requested per retrieval. */
    evidenceLimit: number;
    /**
     * Ask the model to judge every claim against only the passages it cites, and refuse unless
     * all are supported. One extra model call per generated answer. Never replaces the
     * deterministic checks; it adds a semantic one on top of them.
     */
    verifyClaims: boolean;
  };
  /** Per-prompt delimiter token; injectable so tests are deterministic. */
  createNonce: () => string;
}

/** Forwards the run's deadline to the LLM call so a timed-out request stops spending quota. */
export function withSignal(request: Pick<LlmRequest, "system" | "prompt">, config: RunnableConfig): LlmRequest {
  return config.signal ? { ...request, signal: config.signal } : request;
}
