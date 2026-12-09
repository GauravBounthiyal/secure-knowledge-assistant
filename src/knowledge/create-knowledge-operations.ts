import type { AuditLogger } from "../audit/audit.types.js";
import type { AppConfig } from "../config/index.js";
import type { Database } from "../database/pool.js";
import { createSourceRepository } from "../database/repositories/source.repository.js";
import type { Logger } from "../shared/logger.js";
import { createKnowledgeService } from "./create-knowledge-service.js";
import { KnowledgeOperations } from "./knowledge-operations.js";
import type { KnowledgeService } from "./knowledge.service.js";
import { SourceService } from "./source.service.js";

export interface KnowledgeServices {
  knowledge: KnowledgeService;
  sources: SourceService;
  operations: KnowledgeOperations;
}

/**
 * Wires the real knowledge pipeline, source reads and audited operations. The REST server and
 * the MCP server both call this, so they run the same code on the same database.
 */
export function createKnowledgeOperations(
  config: AppConfig,
  db: Database,
  audit: AuditLogger,
  logger?: Logger,
): KnowledgeServices {
  const knowledge = createKnowledgeService(config, db, logger);
  const sources = new SourceService(db, createSourceRepository());
  return { knowledge, sources, operations: new KnowledgeOperations({ knowledge, sources, audit }) };
}
