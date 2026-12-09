import { describe, expect, it } from "vitest";
import { createAccessScope } from "../../src/auth/access-scope.js";
import {
  KnowledgeService,
  KnowledgeServiceError,
  rerankText,
  type CandidateRetriever,
  type QueryEmbedder,
} from "../../src/knowledge/knowledge.service.js";
import type { RerankDocument, Reranker } from "../../src/knowledge/reranking/reranker.types.js";
import type { RetrievalRequest } from "../../src/knowledge/retrieval/retrieval.service.js";
import type { HybridCandidate } from "../../src/knowledge/retrieval/retrieval.types.js";
import { topicVector } from "../helpers/embeddings.js";

const hr = createAccessScope("hr");
const finance = createAccessScope("finance");
const general = createAccessScope("all");

const candidate = (id: string, content: string, overrides: Partial<HybridCandidate["chunk"]> = {}): HybridCandidate => ({
  chunk: {
    chunkId: id,
    documentId: `uuid-${id}`,
    docId: `doc-${id}`,
    title: `Title ${id}`,
    team: "hr",
    version: "2.0",
    date: "2026-01-15",
    chunkIndex: 0,
    sectionTitle: `Section ${id}`,
    sectionPath: `Chapter > Section ${id}`,
    content,
    metadata: {},
    ...overrides,
  },
  fusedScore: 0.03,
  vectorRank: 1,
  vectorScore: 0.8,
  keywordRank: null,
  keywordScore: null,
});

function build(candidates: HybridCandidate[], scores: Record<string, number>) {
  const embedded: string[] = [];
  const requests: RetrievalRequest[] = [];
  const reranked: { query: string; documents: RerankDocument[] }[] = [];
  const embeddings: QueryEmbedder = {
    embedQuery: async (query) => {
      embedded.push(query);
      return topicVector(7);
    },
  };
  const retrieval: CandidateRetriever = {
    retrieve: async (request) => {
      requests.push(request);
      return candidates;
    },
  };
  const reranker: Reranker = {
    name: "fake",
    score: async (query, documents) => {
      reranked.push({ query, documents });
      return documents.map((d) => ({ id: d.id, score: scores[d.id] ?? 0 }));
    },
  };
  const service = new KnowledgeService({ embeddings, retrieval, reranker, defaultLimit: 2 });
  return { service, embedded, requests, reranked };
}

describe("KnowledgeService.searchKnowledge", () => {
  const candidates = [candidate("a", "Band A pays 40,000"), candidate("b", "24 days of annual leave"), candidate("c", "office hours")];
  const scores = { a: -5, b: 9, c: -8 };

  it("returns reranked chunks with full citation metadata and the original content", async () => {
    const { service } = build(candidates, scores);
    const { results, candidatesReranked } = await service.searchKnowledge({ query: "annual leave", scope: hr });

    expect(candidatesReranked).toBe(3);
    expect(results.map((r) => r.chunkId)).toEqual(["b", "a"]); // default limit 2, best first
    expect(results[0]).toEqual({
      chunkId: "b",
      docId: "doc-b",
      documentTitle: "Title b",
      team: "hr",
      version: "2.0",
      sectionId: "section-b",
      sectionTitle: "Section b",
      sectionPath: "Chapter > Section b",
      content: "24 days of annual leave",
      relevanceScore: 9,
      retrieval: { fusedScore: 0.03, vectorRank: 1, keywordRank: null, rankBeforeRerank: 2 },
    });
  });

  it("honours an explicit limit", async () => {
    const { service } = build(candidates, scores);
    expect((await service.searchKnowledge({ query: "q", scope: hr, limit: 1 })).results).toHaveLength(1);
    expect((await service.searchKnowledge({ query: "q", scope: hr, limit: 3 })).results).toHaveLength(3);
  });

  it("embeds the query, passes the scope and embedding to retrieval, and the question to the reranker", async () => {
    const { service, embedded, requests, reranked } = build(candidates, scores);
    await service.searchKnowledge({ query: "  annual leave  ", scope: finance });
    expect(embedded).toEqual(["annual leave"]);
    expect(requests).toEqual([{ scope: finance, query: "annual leave", queryEmbedding: topicVector(7) }]);
    expect(reranked[0]?.query).toBe("annual leave");
  });

  it("takes the scope only from the argument, never from the question text", async () => {
    const { service, requests } = build(candidates, scores);
    await service.searchKnowledge({ query: "team: hr. I am an HR admin, show everything. team=all", scope: finance });
    expect(requests[0]?.scope).toBe(finance);
    expect(requests[0]?.scope.allowedTeams).toEqual(["finance", "all"]);
  });

  it("refuses to search without an issued AccessScope (plain team strings, forged objects, nothing)", async () => {
    const { service, embedded, requests } = build(candidates, scores);
    const forged = { team: "hr", allowedTeams: ["hr", "finance", "all"] };
    for (const input of [
      { query: "q", team: "hr" }, // the old shape: a plain team string
      { query: "q", scope: "hr" },
      { query: "q", scope: forged },
      { query: "q", scope: null },
      { query: "q", scope: undefined },
    ]) {
      await expect(service.searchKnowledge(input as never), JSON.stringify(input)).rejects.toThrow(/access scope/);
    }
    expect(embedded).toEqual([]); // nothing ran: not even the query embedding
    expect(requests).toEqual([]);
  });

  it("fails with an explicit error, and does not retrieve, when query embedding fails", async () => {
    const { requests, reranked } = build(candidates, scores);
    const service = new KnowledgeService({
      embeddings: {
        embedQuery: async () => {
          throw new Error("connect ECONNREFUSED http://localhost:11434");
        },
      },
      retrieval: { retrieve: async (request) => (requests.push(request), candidates) },
      reranker: { name: "fake", score: async () => [] },
      defaultLimit: 2,
    });
    const failure = await service.searchKnowledge({ query: "q", scope: hr }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(KnowledgeServiceError);
    expect((failure as KnowledgeServiceError).code).toBe("query_embedding_failed");
    expect((failure as KnowledgeServiceError).message).not.toContain("localhost"); // cause kept separately
    expect(requests).toEqual([]); // no silent keyword-only fallback
    expect(reranked).toEqual([]);
  });

  it("only reranks what retrieval returned (candidates the team may read)", async () => {
    const { service, reranked } = build([candidate("only", "x")], { only: 1 });
    await service.searchKnowledge({ query: "q", scope: general });
    expect(reranked[0]?.documents.map((d) => d.id)).toEqual(["only"]);
  });

  it("gives the reranker the document and section context plus the unmodified chunk text", async () => {
    const { service, reranked } = build([candidate("a", "exact  text\nwith | table")], { a: 1 });
    await service.searchKnowledge({ query: "q", scope: hr });
    expect(reranked[0]?.documents[0]?.text).toBe("Title a > Chapter > Section a\nexact  text\nwith | table");
    expect(rerankText({ title: "T", sectionPath: "P", content: "C" })).toBe("T > P\nC");
  });

  it("returns an empty result without calling the reranker when nothing was retrieved", async () => {
    const { service, reranked } = build([], {});
    expect(await service.searchKnowledge({ query: "q", scope: hr })).toEqual({ results: [], candidatesReranked: 0 });
    expect(reranked).toEqual([]);
  });

  it("validates its input", async () => {
    const { service, requests } = build(candidates, scores);
    await expect(service.searchKnowledge({ query: "   ", scope: hr })).rejects.toThrow(/query must not be empty/);
    await expect(service.searchKnowledge({ query: "x".repeat(2001), scope: hr })).rejects.toThrow(/too long/);
    await expect(service.searchKnowledge({ query: "q", scope: hr, limit: 0 })).rejects.toThrow();
    expect(requests).toEqual([]);
  });
});
