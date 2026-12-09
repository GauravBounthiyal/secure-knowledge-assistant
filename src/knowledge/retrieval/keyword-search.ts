import { assertAccessScope, type AccessScope } from "../../auth/access-scope.js";
import type { Database } from "../../database/pool.js";
import {
  CHUNK_COLUMNS,
  authorizedDocumentsPredicate,
  toRetrievedChunk,
  type ChunkRow,
} from "./chunk-columns.js";
import type { RankedChunk } from "./retrieval.types.js";

const MAX_TERMS = 32;
const MAX_TERM_LENGTH = 64;

/**
 * Splits a question into search terms: words, numbers, and dotted/colon/hyphenated tokens
 * such as "19.3", "9:30" or "30-60-90" (kept whole so section identifiers and figures match).
 * Terms are passed to PostgreSQL as bound parameters, never concatenated into SQL.
 */
export function extractSearchTerms(query: string): string[] {
  const matches = query.toLowerCase().match(/[\p{L}\p{N}]+(?:[.:/,'-][\p{L}\p{N}]+)*/gu) ?? [];
  const terms = new Set(matches.filter((term) => term.length <= MAX_TERM_LENGTH));
  return [...terms].slice(0, MAX_TERMS);
}

/**
 * PostgreSQL full-text search over chunk heading, body and section path, ranked with
 * ts_rank_cd, restricted in SQL to current documents the caller's team may read.
 *
 * Each term is normalised (stemmed, stop words dropped) with plainto_tsquery and the terms
 * are OR-ed: natural-language questions contain filler words, so requiring every word
 * (AND) would match almost nothing. Ranking rewards chunks matching more and rarer terms.
 */
export async function keywordSearch(
  db: Database,
  scope: AccessScope,
  query: string,
  limit: number,
): Promise<RankedChunk[]> {
  assertAccessScope(scope);
  const terms = extractSearchTerms(query);
  if (terms.length === 0) return [];

  const { rows } = await db.query<ChunkRow & { score: number }>(
    `WITH terms AS (
       SELECT DISTINCT plainto_tsquery('english', t)::text AS q
         FROM unnest($1::text[]) AS t
     ),
     search AS (
       SELECT NULLIF(string_agg(q, ' | '), '')::tsquery AS tsq FROM terms WHERE q <> ''
     )
     SELECT ${CHUNK_COLUMNS},
            ts_rank_cd(c.search_vector, search.tsq, 32) AS score
       FROM search
       JOIN document_chunks c ON c.search_vector @@ search.tsq
       JOIN documents d ON d.id = c.document_id
      WHERE ${authorizedDocumentsPredicate(2)}
      ORDER BY score DESC, c.id
      LIMIT $3`,
    [terms, [...scope.allowedTeams], limit],
  );
  return rows.map((row) => ({ ...toRetrievedChunk(row), score: Number(row.score) }));
}
