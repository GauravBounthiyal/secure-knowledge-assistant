import { loadConfig } from "../../config/index.js";
import { createDatabase } from "../../database/pool.js";
import { createChunkEmbeddingRepository } from "../../database/repositories/chunk-embedding.repository.js";
import { consoleLogger } from "../../shared/logger.js";
import { createEmbeddingProvider } from "./embedding-provider.js";
import { EmbeddingService } from "./embedding.service.js";

/**
 * `npm run embed`: generates embeddings for chunks of current document versions that
 * have none. Safe to re-run; it resumes where a failed run stopped.
 */
async function main(): Promise<number> {
  const config = loadConfig();
  const db = createDatabase(config.databaseUrl);

  try {
    const provider = createEmbeddingProvider(config.embedding);

    // Fail fast with an actionable message instead of one error per batch.
    try {
      await provider.embed(["connectivity check"], "query");
    } catch (error) {
      console.error(
        `Cannot generate embeddings with ${provider.model} at ${config.embedding.ollamaBaseUrl}: ${
          error instanceof Error ? error.message : "unknown error"
        }\n` +
          "Check that Ollama is running and the model is pulled (ollama pull nomic-embed-text).\n" +
          "OLLAMA_BASE_URL must be http://localhost:11434 when running on the host and " +
          "http://host.docker.internal:11434 when running inside Docker.",
      );
      return 1;
    }

    const service = new EmbeddingService({
      db,
      repository: createChunkEmbeddingRepository(),
      provider,
      batchSize: config.embedding.batchSize,
      concurrency: config.embedding.concurrency,
      logger: consoleLogger,
    });
    const summary = await service.embedPendingChunks();

    console.log(
      [
        `Model: ${provider.model} (${provider.dimensions} dimensions)`,
        `Chunks pending (current versions): ${summary.pending}`,
        `Embeddings generated: ${summary.embedded}`,
        `Chunks failed: ${summary.failed.length}`,
        `Batches: ${summary.batches}`,
        `Superseded-version chunks skipped: ${summary.skippedSuperseded}`,
      ].join("\n"),
    );
    for (const failure of summary.failed) console.log(`  - chunk ${failure.chunkId}: ${failure.reason}`);

    return summary.failed.length > 0 ? 1 : 0;
  } finally {
    await db.close();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
