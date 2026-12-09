import type { AppConfig } from "../../config/index.js";
import { CrossEncoderReranker } from "./cross-encoder.reranker.js";
import type { RerankDocument, RerankedItem, Reranker } from "./reranker.types.js";

/**
 * Reranks arbitrary items with any Reranker and keeps the top K.
 * Items are returned as the same objects that went in, so their metadata, citation
 * information and content are untouched. Ties keep their original (pre-rerank) order.
 */
export async function rerank<T>(
  reranker: Reranker,
  query: string,
  items: readonly T[],
  toDocument: (item: T) => RerankDocument,
  topK: number,
): Promise<RerankedItem<T>[]> {
  if (items.length === 0 || topK <= 0) return [];

  const documents = items.map(toDocument);
  const scores = await reranker.score(query, documents);

  const scoreById = new Map<string, number>();
  for (const { id, score } of scores) {
    if (!Number.isFinite(score)) throw new Error(`reranker ${reranker.name} returned a non-finite score`);
    scoreById.set(id, score);
  }

  const ranked = items.map((item, index): RerankedItem<T> => {
    const id = (documents[index] as RerankDocument).id;
    const score = scoreById.get(id);
    if (score === undefined) throw new Error(`reranker ${reranker.name} returned no score for every candidate`);
    return { item, score, originalRank: index + 1 };
  });

  return ranked.sort((a, b) => b.score - a.score || a.originalRank - b.originalRank).slice(0, topK);
}

/** Builds the configured reranker. Add providers (e.g. a cloud API) here and in config. */
export function createReranker(config: AppConfig["reranker"]): Reranker {
  switch (config.provider) {
    case "cross-encoder":
      return new CrossEncoderReranker({ model: config.model, cacheDir: config.cacheDir });
  }
}
