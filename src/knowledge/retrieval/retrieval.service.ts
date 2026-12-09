import { assertAccessScope, canRead, type AccessScope } from "../../auth/access-scope.js";
import type { Database } from "../../database/pool.js";
import { hybridSearch } from "./hybrid-search.js";
import type { HybridCandidate, RetrievalOptions } from "./retrieval.types.js";

export interface RetrievalRequest {
  /** Issued by authentication from the caller's API key. A team string is not accepted. */
  scope: AccessScope;
  query: string;
  /** Embedding of `query` (task "query"). */
  queryEmbedding: number[];
}

/**
 * Hybrid candidate retrieval (vector + keyword + RRF) for one authenticated team.
 *
 * There is deliberately no method that searches without an authenticated scope: the
 * AccessScope is required, checked at runtime, and is what the SQL layer demands.
 * Filtering happens inside both SQL queries, never afterwards.
 */
export class RetrievalService {
  constructor(
    private readonly db: Database,
    private readonly options: RetrievalOptions,
  ) {}

  async retrieve(request: RetrievalRequest): Promise<HybridCandidate[]> {
    const { scope } = request;
    assertAccessScope(scope);
    const candidates = await hybridSearch(this.db, scope, request, this.options);

    // Defence in depth: the SQL already filters; if that ever regressed, fail closed
    // rather than hand an unauthorized chunk to the reranker or the caller.
    for (const candidate of candidates) {
      if (!canRead(scope, candidate.chunk.team)) {
        throw new Error("retrieval returned a chunk outside the caller's access scope");
      }
    }
    return candidates;
  }
}
