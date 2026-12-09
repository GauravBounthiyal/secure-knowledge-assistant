/**
 * Child-process entry used by the security and source evaluations: the real Fastify application
 * (authentication hook, POST /ask, POST /mcp, error handling, request logging) listening on a
 * real port, with the production logger, the production auth/knowledge services and the offline
 * extractive model. It never creates the live LLM provider. The parent captures stdout/stderr to
 * check that no credential or restricted text is ever logged.
 */
import { AskService } from "../../src/agent/ask.service.js";
import { LangGraphAnswerGenerator } from "../../src/agent/answer-generator.js";
import { buildApp } from "../../src/api/app.js";
import { createAuthServices } from "../../src/auth/create-auth-services.js";
import { createDatabase } from "../../src/database/pool.js";
import { createKnowledgeOperations } from "../../src/knowledge/create-knowledge-operations.js";
import { consoleLogger } from "../../src/shared/logger.js";
import { loadEvaluationConfig } from "../config.js";
import { MockLlm, type MockProfile } from "./mock-llm.js";

async function main(): Promise<void> {
  const config = loadEvaluationConfig();
  const db = createDatabase(config.databaseUrl);
  const { authentication, audit } = createAuthServices(db, consoleLogger);
  const { knowledge, operations } = createKnowledgeOperations(config, db, audit, consoleLogger);
  const generator = new LangGraphAnswerGenerator({
    llm: new MockLlm((process.env["EVAL_MOCK_PROFILE"] as MockProfile | undefined) ?? "extractive"),
    knowledge,
    policy: { minRelevanceScore: config.agent.minRelevanceScore, evidenceLimit: config.retrieval.finalResults, verifyClaims: config.agent.verifyClaims },
    timeoutMs: config.agent.timeoutMs,
    logger: consoleLogger,
  });
  const app = buildApp({
    config, db,
    api: { authentication, asker: new AskService({ generator, audit }), operations, logger: consoleLogger },
  });

  const shutdown = async (): Promise<void> => {
    await app.close();
    await knowledge.close();
    await db.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());

  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  console.log(`EVAL_SERVER_READY ${port}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
