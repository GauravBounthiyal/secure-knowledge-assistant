/**
 * Embedding models are trained with different inputs for stored documents and for
 * search queries. The provider applies the model's own prefixes for each task.
 */
export type EmbeddingTask = "document" | "query";

export interface EmbeddingProvider {
  /** Model identifier, for logs only. */
  readonly model: string;
  /** Number of dimensions every returned vector has. */
  readonly dimensions: number;
  /**
   * Embeds `texts` (batch). Returns exactly one vector per input, in input order, each with
   * `dimensions` finite numbers. Implementations must throw rather than return anything else.
   */
  embed(texts: string[], task: EmbeddingTask): Promise<number[][]>;
}

/**
 * Failure from an embedding provider. Messages never contain the texts being embedded.
 * `retryable` tells callers whether trying the same request again could succeed.
 */
export class EmbeddingError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "EmbeddingError";
  }
}

export interface FailedChunk {
  chunkId: string;
  reason: string;
}

export interface EmbeddingRunSummary {
  /** Chunks of current document versions that had no embedding when the run started. */
  pending: number;
  /** Chunks embedded and stored by this run. */
  embedded: number;
  failed: FailedChunk[];
  batches: number;
  /** NULL-embedding chunks of superseded versions, intentionally left untouched. */
  skippedSuperseded: number;
}

/**
 * nomic-embed-text is trained with these task prefixes. Ollama does NOT add them, and
 * omitting them noticeably degrades retrieval quality.
 */
export const NOMIC_TASK_PREFIXES: Record<EmbeddingTask, string> = {
  document: "search_document: ",
  query: "search_query: ",
};

/**
 * Throws unless `vectors` has `expectedCount` vectors of exactly `dimensions` finite numbers.
 * Used by providers on raw output and again by the embedding service before anything is stored.
 */
export function assertValidEmbeddings(
  vectors: unknown,
  expectedCount: number,
  dimensions: number,
): asserts vectors is number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new EmbeddingError(
      `expected ${expectedCount} embeddings but received ${Array.isArray(vectors) ? vectors.length : "none"}`,
      false,
    );
  }
  vectors.forEach((vector: unknown, index) => {
    if (!Array.isArray(vector) || vector.length !== dimensions) {
      throw new EmbeddingError(
        `embedding ${index} has ${Array.isArray(vector) ? vector.length : "no"} dimensions, expected ${dimensions}`,
        false,
      );
    }
    if (!vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
      throw new EmbeddingError(`embedding ${index} contains non-numeric or non-finite values`, false);
    }
  });
}
