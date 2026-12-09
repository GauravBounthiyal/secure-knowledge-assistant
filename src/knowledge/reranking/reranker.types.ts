/** The text a reranker scores. `id` lets callers map scores back to their own objects. */
export interface RerankDocument {
  id: string;
  text: string;
}

export interface RerankScore {
  id: string;
  /** Relevance of the document to the query. Higher is better; scale is provider specific. */
  score: number;
}

/**
 * Second-stage relevance model: reads the query and each candidate TOGETHER (unlike the
 * first-stage vector/keyword retrieval, which scores them independently) and scores how
 * well the candidate answers the query. Implementations may be local models or cloud APIs.
 * It knows nothing about embeddings, databases, teams or chunks.
 */
export interface Reranker {
  /** Human-readable provider/model name for logs. */
  readonly name: string;
  /** Returns exactly one score per input document (any order). */
  score(query: string, documents: RerankDocument[]): Promise<RerankScore[]>;
  /** Optional: release models/sessions. Must be safe to call when nothing was loaded. */
  close?(): Promise<void>;
}

export interface RerankedItem<T> {
  item: T;
  score: number;
  /** 1-based position before reranking, to show how much the reranker changed the order. */
  originalRank: number;
}
