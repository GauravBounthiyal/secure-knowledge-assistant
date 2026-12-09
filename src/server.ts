import { AskService } from "./agent/ask.service.js";
import { createAnswerGenerator } from "./agent/create-answer-generator.js";
import { buildApp } from "./api/app.js";
import { createAuthServices } from "./auth/create-auth-services.js";
import { loadConfig } from "./config/index.js";
import { createDatabase } from "./database/pool.js";
import { createKnowledgeOperations } from "./knowledge/create-knowledge-operations.js";
import { LlmConfigError } from "./llm/llm.types.js";
import { consoleLogger } from "./shared/logger.js";

/** Composition root: wires config, infrastructure and the HTTP app together. */
async function main(): Promise<void> {
  const config = loadConfig();
  const db = createDatabase(config.databaseUrl);

  const { authentication, audit } = createAuthServices(db, consoleLogger);
  const { knowledge, operations } = createKnowledgeOperations(config, db, audit, consoleLogger);

  // POST /ask runs the LangGraph agent. Misconfiguration fails here, at startup, naming variables only.
  let generator;
  try {
    generator = createAnswerGenerator(config, knowledge, consoleLogger);
  } catch (error) {
    await knowledge.close();
    await db.close();
    throw error instanceof LlmConfigError ? error : new Error("The answer agent could not be created");
  }
  const asker = new AskService({ generator, audit });

  const app = buildApp({ config, db, api: { authentication, asker, operations, logger: consoleLogger } });

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, "shutting down");
    await app.close();
    await knowledge.close(); // releases the reranker's native resources before exit
    await db.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  await app.listen({ host: config.host, port: config.port });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
