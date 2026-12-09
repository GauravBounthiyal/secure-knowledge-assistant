import type { AppConfig } from "../config/index.js";
import type { Database } from "../database/pool.js";
import { createChunkEmbeddingRepository } from "../database/repositories/chunk-embedding.repository.js";
import type { Logger } from "../shared/logger.js";
import { createEmbeddingProvider } from "./embeddings/embedding-provider.js";
import { EmbeddingService } from "./embeddings/embedding.service.js";
import { KnowledgeService } from "./knowledge.service.js";
import { createReranker } from "./reranking/reranker.js";
import { RetrievalService } from "./retrieval/retrieval.service.js";

/**
 * Wires the real embedding provider, retrieval service and reranker from configuration.
 * The REST API and MCP server will both call this so they share one knowledge pipeline.
 */
export function createKnowledgeService(config: AppConfig, db: Database, logger?: Logger): KnowledgeService {
  const embeddings = new EmbeddingService({
    db,
    repository: createChunkEmbeddingRepository(),
    provider: createEmbeddingProvider(config.embedding),
    batchSize: config.embedding.batchSize,
    concurrency: config.embedding.concurrency,
    ...(logger ? { logger } : {}),
  });

  return new KnowledgeService({
    embeddings,
    retrieval: new RetrievalService(db, config.retrieval),
    reranker: createReranker(config.reranker),
    defaultLimit: config.retrieval.finalResults,
  });
}
