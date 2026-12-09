import { z } from "zod";
import { assertAccessScope, type AccessScope } from "../auth/access-scope.js";
import type { Team } from "../shared/teams.js";
import { sectionIdOf } from "./section-id.js";
import { rerank } from "./reranking/reranker.js";
import type { Reranker } from "./reranking/reranker.types.js";
import type { RetrievalRequest } from "./retrieval/retrieval.service.js";
import type { HybridCandidate, RetrievedChunk } from "./retrieval/retrieval.types.js";

/** What the knowledge service needs from its collaborators (satisfied by the real services and by fakes). */
export interface QueryEmbedder {
  embedQuery(query: string): Promise<number[]>;
}
export interface CandidateRetriever {
  retrieve(request: RetrievalRequest): Promise<HybridCandidate[]>;
}

export interface KnowledgeServiceDeps {
  embeddings: QueryEmbedder;
  retrieval: CandidateRetriever;
  reranker: Reranker;
  /** Results returned when the caller does not pass `limit`. */
  defaultLimit: number;
}

/** Longest question or query accepted anywhere (REST, MCP and this service share the limit). */
export const MAX_QUERY_CHARS = 2000;

const searchInputSchema = z.object({
  query: z.string().trim().min(1, "query must not be empty").max(MAX_QUERY_CHARS, "query is too long"),
  limit: z.number().int().min(1).max(50).optional(),
});

export interface SearchKnowledgeInput {
  query: string;
  /**
   * Issued by authentication from the caller's API key. Plain team names are not accepted, so
   * neither question text nor request input can choose what is searched.
   */
  scope: AccessScope;
  limit?: number;
}

export type KnowledgeServiceErrorCode = "query_embedding_failed";

/**
 * An explicit, typed failure of the knowledge pipeline. Retrieval is never silently degraded
 * (for example to keyword-only results). The `cause` can contain infrastructure details, so
 * interfaces must map this to a generic error and must not return the cause to clients.
 */
export class KnowledgeServiceError extends Error {
  constructor(
    readonly code: KnowledgeServiceErrorCode,
    message: string,
    options?: { cause: unknown },
  ) {
    super(message, options);
    this.name = "KnowledgeServiceError";
  }
}

/** A relevant chunk with everything needed to cite it. */
export interface KnowledgeChunk {
  chunkId: string;
  /** Business document identifier, e.g. "hr-leave-policy". */
  docId: string;
  documentTitle: string;
  /**
   * The team that owns the document. Used for defence-in-depth checks (a consumer can re-verify
   * that every chunk it holds is readable by the caller); it is never shown to clients.
   */
  team: Team;
  version: string;
  /** Public section identifier (see section-id.ts); usable with get_document_section. */
  sectionId: string;
  sectionTitle: string;
  sectionPath: string;
  /** Exact stored chunk text. */
  content: string;
  /** Cross-encoder relevance score (higher = more relevant; roughly > 0 means relevant). */
  relevanceScore: number;
  /** How the chunk was found, for transparency and debugging. */
  retrieval: {
    fusedScore: number;
    vectorRank: number | null;
    keywordRank: number | null;
    /** Position (1-based) among the merged candidates before reranking. */
    rankBeforeRerank: number;
  };
}

export interface KnowledgeSearchResult {
  results: KnowledgeChunk[];
  /** Number of merged candidates the reranker scored. */
  candidatesReranked: number;
}

/** What the reranker reads for a chunk: document and section context plus the chunk text. */
export function rerankText(chunk: Pick<RetrievedChunk, "title" | "sectionPath" | "content">): string {
  return `${chunk.title} > ${chunk.sectionPath}\n${chunk.content}`;
}

/**
 * The single entry point for knowledge retrieval, shared by every interface (REST, MCP):
 *   1. embed the query
 *   2-4. authorization-filtered vector + keyword search, merged with RRF
 *   5. rerank the merged candidates with a cross-encoder
 *   6. return the top chunks with citation metadata
 * It does not generate an answer.
 */
export class KnowledgeService {
  constructor(private readonly deps: KnowledgeServiceDeps) {}

  /** Releases native resources held by the reranker (call on shutdown, before process exit). */
  async close(): Promise<void> {
    await this.deps.reranker.close?.();
  }

  async searchKnowledge(rawInput: SearchKnowledgeInput): Promise<KnowledgeSearchResult> {
    // First, before any work: no authenticated scope, no search.
    assertAccessScope(rawInput.scope);
    const input = searchInputSchema.parse(rawInput);
    const { scope } = rawInput;
    const limit = input.limit ?? this.deps.defaultLimit;

    let queryEmbedding: number[];
    try {
      queryEmbedding = await this.deps.embeddings.embedQuery(input.query);
    } catch (cause) {
      throw new KnowledgeServiceError(
        "query_embedding_failed",
        "Query embedding failed; no retrieval was performed",
        { cause },
      );
    }

    // Team filtering happens inside the SQL of both searches. Only candidates the team
    // may read exist past this point, so only those can reach the reranker.
    const candidates = await this.deps.retrieval.retrieve({
      scope,
      query: input.query,
      queryEmbedding,
    });

    const reranked = await rerank(
      this.deps.reranker,
      input.query,
      candidates,
      (candidate) => ({ id: candidate.chunk.chunkId, text: rerankText(candidate.chunk) }),
      limit,
    );

    return {
      candidatesReranked: candidates.length,
      results: reranked.map(({ item, score, originalRank }) => ({
        chunkId: item.chunk.chunkId,
        docId: item.chunk.docId,
        documentTitle: item.chunk.title,
        team: item.chunk.team,
        version: item.chunk.version,
        sectionId: sectionIdOf({
          sectionNumber: item.chunk.metadata["sectionNumber"],
          sectionTitle: item.chunk.sectionTitle,
        }),
        sectionTitle: item.chunk.sectionTitle,
        sectionPath: item.chunk.sectionPath,
        content: item.chunk.content,
        relevanceScore: score,
        retrieval: {
          fusedScore: item.fusedScore,
          vectorRank: item.vectorRank,
          keywordRank: item.keywordRank,
          rankBeforeRerank: originalRank,
        },
      })),
    };
  }
}
