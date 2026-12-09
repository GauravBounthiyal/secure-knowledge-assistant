import type { CitationGroup, EvalCategory, EvalKey, SectionRef } from "../fixtures/types.js";

/** One retrieved passage, metadata only (passage text is never stored in results). */
export interface RankedResult {
  rank: number;
  docId: string;
  documentTitle: string;
  version: string;
  sectionId: string;
  sectionTitle: string;
  score: number;
}

export type MatchLevel = "section" | "document";

const matches = (result: RankedResult, ref: SectionRef, level: MatchLevel): boolean =>
  result.docId === ref.docId && (level === "document" || result.sectionId === ref.sectionId);

/** Best (lowest) rank at which the group is satisfied, or null. */
export function groupRank(results: RankedResult[], group: CitationGroup, level: MatchLevel, k = Infinity): number | null {
  let best: number | null = null;
  for (const result of results) {
    if (result.rank > k) continue;
    if (group.anyOf.some((ref) => matches(result, ref, level))) best = best === null ? result.rank : Math.min(best, result.rank);
  }
  return best;
}

/**
 * The rank at which EVERY required citation group is first satisfied (the largest of the groups'
 * best ranks), or null if a required group is missing from the results. Optional groups are
 * ignored. A case that needs two sections (Q26, Q33) is therefore a hit only when both are present.
 */
export function caseRank(results: RankedResult[], groups: CitationGroup[], level: MatchLevel = "section", k = Infinity): number | null {
  const required = groups.filter((group) => !group.optional);
  if (required.length === 0) return null;
  let worst = 0;
  for (const group of required) {
    const rank = groupRank(results, group, level, k);
    if (rank === null) return null;
    worst = Math.max(worst, rank);
  }
  return worst;
}

export const hitAt = (rank: number | null, k: number): boolean => rank !== null && rank <= k;
export const reciprocalRank = (rank: number | null): number => (rank === null ? 0 : 1 / rank);

/** True when a result matches any acceptable section of any group (required, optional or diagnostic). */
export function isRelevant(result: RankedResult, groups: CitationGroup[], extra: SectionRef[] = []): boolean {
  return groups.some((group) => group.anyOf.some((ref) => matches(result, ref, "section"))) || extra.some((ref) => matches(result, ref, "section"));
}

export interface RetrievalRecord {
  id: number;
  key: EvalKey;
  category: EvalCategory;
  /** Whether the expected subsection (a numbered `###` section) was asked for. */
  subsectionCase: boolean;
  sectionRank: number | null;
  documentRank: number | null;
}

export interface RetrievalSummary {
  n: number;
  hitAt1: number;
  hitAt3: number;
  hitAt5: number;
  mrr: number;
  documentHitAt5: number;
  /** Expected numbered subsection in the top 5 (handbook questions only). */
  subsectionHitAt5: { hits: number; of: number };
}

const count = (records: RetrievalRecord[], predicate: (r: RetrievalRecord) => boolean): number => records.filter(predicate).length;

export function summarize(records: RetrievalRecord[]): RetrievalSummary {
  const sub = records.filter((r) => r.subsectionCase);
  return {
    n: records.length,
    hitAt1: count(records, (r) => hitAt(r.sectionRank, 1)),
    hitAt3: count(records, (r) => hitAt(r.sectionRank, 3)),
    hitAt5: count(records, (r) => hitAt(r.sectionRank, 5)),
    mrr: records.length === 0 ? 0 : records.reduce((sum, r) => sum + reciprocalRank(r.sectionRank), 0) / records.length,
    documentHitAt5: count(records, (r) => hitAt(r.documentRank, 5)),
    subsectionHitAt5: { hits: count(sub, (r) => hitAt(r.sectionRank, 5)), of: sub.length },
  };
}

export function breakdown<K extends string>(records: RetrievalRecord[], by: (r: RetrievalRecord) => K): Record<K, RetrievalSummary> {
  const groups = new Map<K, RetrievalRecord[]>();
  for (const record of records) groups.set(by(record), [...(groups.get(by(record)) ?? []), record]);
  return Object.fromEntries([...groups].map(([name, rows]) => [name, summarize(rows)])) as Record<K, RetrievalSummary>;
}
