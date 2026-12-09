import type { Queryable } from "../pool.js";

/** A chunk waiting for an embedding, with the document context used to build its embedding text. */
export interface PendingChunk {
  id: string;
  content: string;
  sectionPath: string;
  documentTitle: string;
}

export interface EmbeddingWrite {
  chunkId: string;
  embedding: number[];
}

/** Persistence for the embedding step. Takes a `Queryable` so callers control transactions. */
export interface ChunkEmbeddingRepository {
  /**
   * Chunks of CURRENT document versions whose embedding is NULL, ordered by id and
   * starting after `afterId` (keyset pagination, so a chunk that fails is not re-read
   * within the same run).
   */
  fetchPending(q: Queryable, afterId: string | null, limit: number): Promise<PendingChunk[]>;
  countPending(q: Queryable): Promise<number>;
  /** NULL-embedding chunks that belong to superseded versions (never embedded). */
  countSkippedSuperseded(q: Queryable): Promise<number>;
  /**
   * Stores embeddings only where the chunk still has none, so re-running or running
   * concurrently never overwrites an existing embedding. Returns how many rows were written.
   */
  saveEmbeddings(q: Queryable, items: EmbeddingWrite[]): Promise<number>;
}

export function createChunkEmbeddingRepository(): ChunkEmbeddingRepository {
  return {
    async fetchPending(q, afterId, limit) {
      const { rows } = await q.query<{
        id: string;
        content: string;
        section_path: string;
        title: string;
      }>(
        `SELECT c.id, c.content, c.section_path, d.title
           FROM document_chunks c
           JOIN documents d ON d.id = c.document_id
          WHERE d.is_current
            AND c.embedding IS NULL
            AND ($1::uuid IS NULL OR c.id > $1::uuid)
          ORDER BY c.id
          LIMIT $2`,
        [afterId, limit],
      );
      return rows.map((row) => ({
        id: row.id,
        content: row.content,
        sectionPath: row.section_path,
        documentTitle: row.title,
      }));
    },

    async countPending(q) {
      const { rows } = await q.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM document_chunks c JOIN documents d ON d.id = c.document_id
          WHERE d.is_current AND c.embedding IS NULL`,
      );
      return Number(rows[0]?.n ?? 0);
    },

    async countSkippedSuperseded(q) {
      const { rows } = await q.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM document_chunks c JOIN documents d ON d.id = c.document_id
          WHERE NOT d.is_current AND c.embedding IS NULL`,
      );
      return Number(rows[0]?.n ?? 0);
    },

    async saveEmbeddings(q, items) {
      if (items.length === 0) return 0;
      const { rows } = await q.query<{ id: string }>(
        `UPDATE document_chunks c
            SET embedding = v.embedding::vector(768)
           FROM unnest($1::uuid[], $2::text[]) AS v(id, embedding)
          WHERE c.id = v.id AND c.embedding IS NULL
        RETURNING c.id`,
        [items.map((item) => item.chunkId), items.map((item) => JSON.stringify(item.embedding))],
      );
      return rows.length;
    },
  };
}
