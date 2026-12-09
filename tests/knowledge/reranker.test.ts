import { describe, expect, it } from "vitest";
import { rerank } from "../../src/knowledge/reranking/reranker.js";
import type { RerankDocument, RerankScore, Reranker } from "../../src/knowledge/reranking/reranker.types.js";

interface Item {
  id: string;
  title: string;
  version: string;
  sectionPath: string;
  content: string;
}

const item = (id: string, content: string): Item => ({
  id,
  title: `Doc ${id}`,
  version: "2.0",
  sectionPath: `Chapter > Section ${id}`,
  content,
});

/**
 * Test double that scores by query-word overlap. It exercises the second-stage plumbing
 * (sorting, topK, metadata preservation); the real model is covered by the gated
 * cross-encoder integration test.
 */
class OverlapReranker implements Reranker {
  readonly name = "fake-overlap";
  seen: RerankDocument[] = [];
  async score(query: string, documents: RerankDocument[]): Promise<RerankScore[]> {
    this.seen = documents;
    const words = new Set(query.toLowerCase().split(/\W+/));
    return documents.map((d) => ({
      id: d.id,
      score: d.text.toLowerCase().split(/\W+/).filter((w) => words.has(w)).length,
    }));
  }
}

const toDocument = (i: Item): RerankDocument => ({ id: i.id, text: i.content });

describe("rerank", () => {
  const items = [
    item("irrelevant", "Office hours are 9:30 to 18:00 on weekdays."),
    item("partial", "Employees receive sick leave when ill."),
    item("relevant", "Full-time employees receive 24 days of annual leave per year."),
  ];

  it("ranks relevant candidates above irrelevant ones", async () => {
    const result = await rerank(new OverlapReranker(), "how many days of annual leave", items, toDocument, 3);
    expect(result.map((r) => r.item.id)).toEqual(["relevant", "partial", "irrelevant"]);
    expect(result[0]?.score).toBeGreaterThan(result[2]?.score ?? Infinity);
  });

  it("records the original rank so the effect of reranking is visible", async () => {
    const result = await rerank(new OverlapReranker(), "annual leave days", items, toDocument, 3);
    expect(result.map((r) => [r.item.id, r.originalRank])).toEqual([
      ["relevant", 3],
      ["partial", 2],
      ["irrelevant", 1],
    ]);
  });

  it("returns only the top K", async () => {
    expect(await rerank(new OverlapReranker(), "annual leave", items, toDocument, 1)).toHaveLength(1);
    expect(await rerank(new OverlapReranker(), "annual leave", items, toDocument, 10)).toHaveLength(3);
  });

  it("returns the same objects: citation metadata and content are untouched", async () => {
    const snapshot = structuredClone(items);
    const result = await rerank(new OverlapReranker(), "annual leave", items, toDocument, 3);
    for (const entry of result) {
      expect(items).toContain(entry.item); // same reference, not a copy
    }
    expect(items).toEqual(snapshot);
    const top = result[0]?.item;
    expect(top).toMatchObject({ title: "Doc relevant", version: "2.0", sectionPath: "Chapter > Section relevant" });
  });

  it("passes the original, unmodified text to the reranker", async () => {
    const reranker = new OverlapReranker();
    await rerank(reranker, "annual leave", items, toDocument, 3);
    expect(reranker.seen.map((d) => d.text)).toEqual(items.map((i) => i.content));
  });

  it("keeps the original order for equal scores", async () => {
    const flat: Reranker = { name: "flat", score: async (_q, docs) => docs.map((d) => ({ id: d.id, score: 1 })) };
    const result = await rerank(flat, "q", items, toDocument, 3);
    expect(result.map((r) => r.item.id)).toEqual(["irrelevant", "partial", "relevant"]);
  });

  it("does not call the reranker when there is nothing to rerank", async () => {
    const reranker = new OverlapReranker();
    expect(await rerank(reranker, "q", [], toDocument, 5)).toEqual([]);
    expect(reranker.seen).toEqual([]);
  });

  it("fails loudly if the reranker omits a candidate or returns a bad score", async () => {
    const missing: Reranker = { name: "missing", score: async (_q, docs) => docs.slice(1).map((d) => ({ id: d.id, score: 1 })) };
    await expect(rerank(missing, "q", items, toDocument, 3)).rejects.toThrow(/no score/);
    const nan: Reranker = { name: "nan", score: async (_q, docs) => docs.map((d) => ({ id: d.id, score: Number.NaN })) };
    await expect(rerank(nan, "q", items, toDocument, 3)).rejects.toThrow(/non-finite/);
  });

  it("propagates reranker errors", async () => {
    const broken: Reranker = {
      name: "broken",
      score: async () => {
        throw new Error("model unavailable");
      },
    };
    await expect(rerank(broken, "q", items, toDocument, 3)).rejects.toThrow("model unavailable");
  });
});
