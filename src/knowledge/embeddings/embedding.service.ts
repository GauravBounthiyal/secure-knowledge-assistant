import { EMBEDDING_DIMENSIONS } from "../../config/index.js";
import type { Database } from "../../database/pool.js";
import type {
  ChunkEmbeddingRepository,
  PendingChunk,
} from "../../database/repositories/chunk-embedding.repository.js";
import { runWithConcurrency } from "../../shared/concurrency.js";
import { silentLogger, type Logger } from "../../shared/logger.js";
import {
  EmbeddingError,
  assertValidEmbeddings,
  type EmbeddingProvider,
  type EmbeddingRunSummary,
} from "./embedding.types.js";

export interface EmbeddingServiceDeps {
  db: Database;
  repository: ChunkEmbeddingRepository;
  provider: EmbeddingProvider;
  batchSize: number;
  /** Maximum number of embedding requests in flight at once. */
  concurrency: number;
  logger?: Logger;
}

/** Stop the run after this many failed batches in a row (e.g. Ollama is down). */
const MAX_CONSECUTIVE_FAILURES = 3;

/**
 * What gets embedded for a chunk: document title and section path give the model the
 * context a bare chunk lacks ("24 days" means little without "Leave Policy > Annual Leave").
 * The stored chunk content itself is never modified.
 */
export function buildEmbeddingText(chunk: Pick<PendingChunk, "documentTitle" | "sectionPath" | "content">): string {
  return `${chunk.documentTitle} > ${chunk.sectionPath}\n\n${chunk.content}`;
}

export class EmbeddingService {
  private readonly db: Database;
  private readonly repository: ChunkEmbeddingRepository;
  private readonly provider: EmbeddingProvider;
  private readonly batchSize: number;
  private readonly concurrency: number;
  private readonly logger: Logger;

  constructor(deps: EmbeddingServiceDeps) {
    if (deps.provider.dimensions !== EMBEDDING_DIMENSIONS) {
      // Vectors of any other size can never be stored in the vector(768) column.
      throw new Error(
        `embedding provider produces ${deps.provider.dimensions} dimensions but the database column holds ${EMBEDDING_DIMENSIONS}`,
      );
    }
    this.db = deps.db;
    this.repository = deps.repository;
    this.provider = deps.provider;
    this.batchSize = deps.batchSize;
    this.concurrency = deps.concurrency;
    this.logger = deps.logger ?? silentLogger;
  }

  /** Embeds a search query (with the query task prefix). Throws if the result is invalid. */
  async embedQuery(query: string): Promise<number[]> {
    const vectors = await this.provider.embed([query], "query");
    assertValidEmbeddings(vectors, 1, this.provider.dimensions);
    return vectors[0] as number[];
  }

  /**
   * Embeds every chunk of a current document version that has no embedding yet.
   * Safe to re-run and to resume after a failure: finished chunks are never selected again,
   * and an embedding is only ever written where none exists.
   */
  async embedPendingChunks(): Promise<EmbeddingRunSummary> {
    const summary: EmbeddingRunSummary = {
      pending: await this.repository.countPending(this.db),
      embedded: 0,
      failed: [],
      batches: 0,
      skippedSuperseded: await this.repository.countSkippedSuperseded(this.db),
    };

    let cursor: string | null = null;
    let consecutiveFailures = 0;
    const stopped = (): boolean => consecutiveFailures >= MAX_CONSECUTIVE_FAILURES;

    while (!stopped()) {
      const page = await this.repository.fetchPending(this.db, cursor, this.batchSize * this.concurrency);
      const last = page.at(-1);
      if (!last) break;
      cursor = last.id;

      const batches: PendingChunk[][] = [];
      for (let i = 0; i < page.length; i += this.batchSize) batches.push(page.slice(i, i + this.batchSize));

      await runWithConcurrency(
        batches,
        this.concurrency,
        async (batch) => {
          summary.batches++;
          const failedChunks = await this.embedBatch(batch, summary);
          // A batch counts as failed only if none of its chunks could be embedded.
          consecutiveFailures = failedChunks >= batch.length ? consecutiveFailures + 1 : 0;
        },
        stopped,
      );
    }

    if (stopped()) {
      this.logger.error(
        { consecutiveFailures },
        "stopping early after repeated embedding failures; remaining chunks stay pending and will be retried on the next run",
      );
    }
    return summary;
  }

  /** Returns how many chunks of the batch failed. Records results in `summary`; never throws for provider errors. */
  private async embedBatch(batch: PendingChunk[], summary: EmbeddingRunSummary): Promise<number> {
    try {
      // Await first, then add: `x += await f()` would read x before the await and lose
      // updates made by concurrent batches.
      const stored = await this.embedAndStore(batch);
      summary.embedded += stored;
      return 0;
    } catch (error) {
      const reason = describeError(error);
      const isolate = batch.length > 1 && error instanceof EmbeddingError && !error.retryable;
      this.logger.warn(
        { chunkIds: batch.map((chunk) => chunk.id), reason, isolating: isolate },
        "embedding batch failed",
      );

      if (!isolate) {
        for (const chunk of batch) summary.failed.push({ chunkId: chunk.id, reason });
        return batch.length;
      }

      // A bad input (e.g. over-long chunk) would fail the whole batch: retry one by one
      // so only the offending chunk is left pending.
      let failedCount = 0;
      for (const chunk of batch) {
        try {
          const stored = await this.embedAndStore([chunk]);
          summary.embedded += stored;
        } catch (singleError) {
          failedCount++;
          const singleReason = describeError(singleError);
          this.logger.warn({ chunkId: chunk.id, reason: singleReason }, "embedding chunk failed");
          summary.failed.push({ chunkId: chunk.id, reason: singleReason });
        }
      }
      return failedCount;
    }
  }

  private async embedAndStore(batch: PendingChunk[]): Promise<number> {
    const vectors = await this.provider.embed(batch.map(buildEmbeddingText), "document");
    // Re-validated here: nothing reaches the database unless it is exactly right.
    assertValidEmbeddings(vectors, batch.length, EMBEDDING_DIMENSIONS);
    return this.repository.saveEmbeddings(
      this.db,
      batch.map((chunk, index) => ({ chunkId: chunk.id, embedding: vectors[index] as number[] })),
    );
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
