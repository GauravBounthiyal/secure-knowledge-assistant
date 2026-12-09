import type { Team } from "../../shared/teams.js";

/** A chunk with the document metadata needed for citations. */
export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  /** Business identifier of the document, e.g. "hr-leave-policy". */
  docId: string;
  title: string;
  team: Team;
  version: string;
  /** YYYY-MM-DD */
  date: string;
  chunkIndex: number;
  sectionTitle: string;
  sectionPath: string;
  /** Exact stored chunk text. */
  content: string;
  /** Stored chunk metadata (parentSection, sectionNumber, level, part...). */
  metadata: Record<string, unknown>;
}

/** One result from a single search stage, with that stage's raw score. */
export interface RankedChunk extends RetrievedChunk {
  /** Vector search: cosine similarity (1 = identical). Keyword search: ts_rank_cd. */
  score: number;
}

/** A chunk after merging the vector and keyword result lists. */
export interface HybridCandidate {
  chunk: RetrievedChunk;
  /** Reciprocal Rank Fusion score: sum over lists of 1 / (k + rank). */
  fusedScore: number;
  /** 1-based rank within the vector results, or null if the chunk was not in them. */
  vectorRank: number | null;
  vectorScore: number | null;
  keywordRank: number | null;
  keywordScore: number | null;
}

export interface RetrievalOptions {
  vectorCandidates: number;
  keywordCandidates: number;
  /** Maximum candidates handed to the reranker after merging. */
  mergedCandidates: number;
  /** RRF constant; larger values flatten the influence of top ranks. */
  rrfK: number;
}
