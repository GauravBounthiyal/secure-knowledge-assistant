import type { AppConfig } from "../config/index.js";
import type { KnowledgeService } from "../knowledge/knowledge.service.js";
import { createLlmProvider } from "../llm/llm.factory.js";
import type { Logger } from "../shared/logger.js";
import { LangGraphAnswerGenerator, type AnswerGenerator } from "./answer-generator.js";

/**
 * Wires the LangGraph agent from configuration: the configured LLM provider for analysis,
 * assessment and generation, and the SAME KnowledgeService (Ollama embeddings, hybrid retrieval,
 * cross-encoder) that the MCP tools use. Throws `LlmConfigError` if the LLM is not configured.
 */
export function createAnswerGenerator(config: AppConfig, knowledge: KnowledgeService, logger?: Logger): AnswerGenerator {
  const llm = createLlmProvider(config.llm, logger);
  return new LangGraphAnswerGenerator({
    llm,
    knowledge,
    policy: {
      minRelevanceScore: config.agent.minRelevanceScore,
      evidenceLimit: config.retrieval.finalResults,
      verifyClaims: config.agent.verifyClaims,
    },
    timeoutMs: config.agent.timeoutMs,
    ...(logger ? { logger } : {}),
  });
}
