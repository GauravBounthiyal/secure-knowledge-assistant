import type { AccessScope } from "../../auth/access-scope.js";
import type { Database } from "../../database/pool.js";
import { keywordSearch } from "./keyword-search.js";
import type { HybridCandidate, RankedChunk, RetrievalOptions } from "./retrieval.types.js";
import { vectorSearch } from "./vector-search.js";

/**
 * Reciprocal Rank Fusion: each list contributes 1 / (k + rank) for every chunk it contains,
 * and a chunk's score is the sum. It needs no score calibration between cosine similarity
 * and ts_rank, rewards chunks found by both methods, and is easy to explain.
 * Duplicates (same chunk in both lists) are merged into one candidate.
 * Ordering is deterministic: fused score, then best single rank, then chunk id.
 */
export function reciprocalRankFusion(
  vectorResults: RankedChunk[],
  keywordResults: RankedChunk[],
  options: Pick<RetrievalOptions, "rrfK" | "mergedCandidates">,
): HybridCandidate[] {
  const merged = new Map<string, HybridCandidate>();

  const add = (results: RankedChunk[], source: "vector" | "keyword"): void => {
    results.forEach((result, index) => {
      const rank = index + 1;
      const { score, ...chunk } = result;
      const candidate: HybridCandidate = merged.get(result.chunkId) ?? {
        chunk,
        fusedScore: 0,
        vectorRank: null,
        vectorScore: null,
        keywordRank: null,
        keywordScore: null,
      };
      candidate.fusedScore += 1 / (options.rrfK + rank);
      if (source === "vector") {
        candidate.vectorRank = rank;
        candidate.vectorScore = score;
      } else {
        candidate.keywordRank = rank;
        candidate.keywordScore = score;
      }
      merged.set(result.chunkId, candidate);
    });
  };

  add(vectorResults, "vector");
  add(keywordResults, "keyword");

  const bestRank = (c: HybridCandidate): number => Math.min(c.vectorRank ?? Infinity, c.keywordRank ?? Infinity);
  return [...merged.values()]
    .sort(
      (a, b) =>
        b.fusedScore - a.fusedScore ||
        bestRank(a) - bestRank(b) ||
        a.chunk.chunkId.localeCompare(b.chunk.chunkId),
    )
    .slice(0, options.mergedCandidates);
}

/** Runs authorization-scoped vector and keyword search in parallel and fuses the results. */
export async function hybridSearch(
  db: Database,
  scope: AccessScope,
  input: { query: string; queryEmbedding: number[] },
  options: RetrievalOptions,
): Promise<HybridCandidate[]> {
  const [vectorResults, keywordResults] = await Promise.all([
    vectorSearch(db, scope, input.queryEmbedding, options.vectorCandidates),
    keywordSearch(db, scope, input.query, options.keywordCandidates),
  ]);
  return reciprocalRankFusion(vectorResults, keywordResults, options);
}
