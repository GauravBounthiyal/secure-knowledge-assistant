import type { RunnableConfig } from "@langchain/core/runnables";
import type { AgentDeps } from "../deps.js";
import { scopeFrom, type AgentStateType } from "../state.js";

/**
 * Retrieval through the shared KnowledgeService, with the AUTHENTICATED scope.
 *
 * The scope is read from the run config (set by the caller from AuthenticationService), never
 * from graph state or model output, and KnowledgeService applies it inside the SQL of both
 * searches. Nothing is retrieved globally and filtered afterwards.
 *
 * The first call searches the user's original question; after the single rewrite it searches the
 * rewritten query. Passages whose cross-encoder score is below the configured floor are dropped
 * here, before any model sees them (the floor is a necessary condition for evidence, never a
 * sufficient one: see the README's relevance policy). Each retrieval REPLACES the previous
 * evidence, because cross-encoder scores are only comparable within one query.
 */
export function createRetrieveEvidenceNode(deps: AgentDeps) {
  return async (state: AgentStateType, config: RunnableConfig): Promise<Partial<AgentStateType>> => {
    const scope = scopeFrom(config);
    const { results } = await deps.knowledge.searchKnowledge({
      query: state.searchQuery,
      scope,
      limit: deps.policy.evidenceLimit,
    });
    // `>=` is false for NaN, so a malformed score is dropped rather than trusted.
    const evidence = results.filter((chunk) => chunk.relevanceScore >= deps.policy.minRelevanceScore);
    return { evidence, retrievalCount: state.retrievalCount + 1, assessment: null };
  };
}
