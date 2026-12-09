import { EMBEDDING_DIMENSIONS } from "../../config/index.js";
import { assertAccessScope, type AccessScope } from "../../auth/access-scope.js";
import type { Database } from "../../database/pool.js";
import { assertValidEmbeddings } from "../embeddings/embedding.types.js";
import {
  CHUNK_COLUMNS,
  authorizedDocumentsPredicate,
  toRetrievedChunk,
  type ChunkRow,
} from "./chunk-columns.js";
import type { RankedChunk } from "./retrieval.types.js";

/**
 * Nearest chunks by cosine distance (pgvector `<=>`), restricted in SQL to current
 * documents the caller's team may read, and to chunks that have an embedding.
 *
 * With an HNSW index, a filtered query can stop early and return too few rows (the index
 * returns its nearest N, then the filter removes some). pgvector 0.8's iterative scan keeps
 * scanning until `limit` rows pass the filter, so we enable it for this query only.
 */
export async function vectorSearch(
  db: Database,
  scope: AccessScope,
  queryEmbedding: number[],
  limit: number,
): Promise<RankedChunk[]> {
  assertAccessScope(scope);
  assertValidEmbeddings([queryEmbedding], 1, EMBEDDING_DIMENSIONS);

  return db.transaction(async (tx) => {
    await tx.query("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)");
    const { rows } = await tx.query<ChunkRow & { score: number }>(
      `SELECT ${CHUNK_COLUMNS},
              1 - (c.embedding <=> $1::vector) AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
        WHERE ${authorizedDocumentsPredicate(2)}
          AND c.embedding IS NOT NULL
        ORDER BY c.embedding <=> $1::vector, c.id
        LIMIT $3`,
      [JSON.stringify(queryEmbedding), [...scope.allowedTeams], limit],
    );
    return rows.map((row) => ({ ...toRetrievedChunk(row), score: Number(row.score) }));
  });
}
