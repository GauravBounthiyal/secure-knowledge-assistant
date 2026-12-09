import type { AccessScope } from "../../src/auth/access-scope.js";
import type { KnowledgeChunk, KnowledgeSearchResult, SearchKnowledgeInput } from "../../src/knowledge/knowledge.service.js";

export function knowledgeChunk(id: string, overrides: Partial<KnowledgeChunk> = {}): KnowledgeChunk {
  return {
    chunkId: `chunk-${id}`,
    docId: `doc-${id}`,
    documentTitle: `Title ${id}`,
    team: "all",
    version: "1.0",
    sectionId: `section-${id}`,
    sectionTitle: `Section ${id}`,
    sectionPath: `Chapter > Section ${id}`,
    content: `Content of ${id}`,
    relevanceScore: 5,
    retrieval: { fusedScore: 0.03, vectorRank: 1, keywordRank: null, rankBeforeRerank: 1 },
    ...overrides,
  };
}

/**
 * A KnowledgeService stand-in whose results depend on the query, recording every call. Used to
 * script "the first search finds X, the rewritten search finds Y".
 */
export function createQueryKnowledge(resultsFor: (query: string, call: number) => KnowledgeChunk[]) {
  const calls: { query: string; scope: AccessScope; limit: number | undefined }[] = [];
  return {
    calls,
    async searchKnowledge(input: SearchKnowledgeInput): Promise<KnowledgeSearchResult> {
      const results = resultsFor(input.query, calls.length);
      calls.push({ query: input.query, scope: input.scope, limit: input.limit });
      return { results, candidatesReranked: results.length };
    },
  };
}

/** A KnowledgeService stand-in that records every call and returns fixed chunks (or throws). */
export function createFakeKnowledge(chunks: KnowledgeChunk[] = [], failure?: Error) {
  const calls: { query: string; scope: AccessScope; limit: number | undefined }[] = [];
  return {
    calls,
    async searchKnowledge(input: SearchKnowledgeInput): Promise<KnowledgeSearchResult> {
      calls.push({ query: input.query, scope: input.scope, limit: input.limit });
      if (failure) throw failure;
      return { results: chunks, candidatesReranked: chunks.length };
    },
  };
}
