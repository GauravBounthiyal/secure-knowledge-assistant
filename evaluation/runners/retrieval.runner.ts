import type { KnowledgeChunk } from "../../src/knowledge/knowledge.service.js";
import { loadEvaluationConfig, runMetadata, RESULT_FILES, type RunMetadata } from "../config.js";
import { DOC_TEAMS, READABLE_TEAMS, loadEvaluationCases, restrictedMarkersFor } from "../fixtures/evaluation-cases.js";
import { EVAL_KEYS, type EvalCase, type EvalKey } from "../fixtures/types.js";
import {
  breakdown, caseRank, groupRank, isRelevant, summarize, type RankedResult, type RetrievalRecord, type RetrievalSummary,
} from "../metrics/retrieval.metrics.js";
import { findMarkers } from "../metrics/security.metrics.js";
import { saveResult } from "../support/io.js";
import { createRuntime, type EvalRuntime } from "../support/runtime.js";
import { loadSourceSections, sectionKey, type SourceSection } from "../support/source-index.js";

/** Passages the agent and the report look at: the application's own final result size. */
export const RETRIEVAL_LIMIT = 5;

export interface RetrievedRow extends RankedResult {
  team: "hr" | "finance" | "all";
}

export interface CaseRetrieval {
  id: number;
  key: EvalKey;
  /** True for the key the official question is asked with; other rows are cross-scope checks. */
  primary: boolean;
  category: EvalCase["category"];
  behavior: EvalCase["behavior"];
  results: RetrievedRow[];
  /** Rank at which every required citation group is present (section level), or null. */
  sectionRank: number | null;
  documentRank: number | null;
  /** Rank of the 17.7 diagnostic section (Q42 only). */
  diagnosticRank: number | null;
  topScore: number | null;
  /** Number of the five results that are an expected (answer) section. */
  relevantInTop: number;
  /** Results the key may not read, results naming restricted content, results from non-current versions. */
  scopeViolations: string[];
}

export interface RetrievalResult {
  meta: RunMetadata;
  limit: number;
  searches: number;
  rows: CaseRetrieval[];
  summary: {
    answerable: RetrievalSummary;
    byKey: Record<string, RetrievalSummary>;
    byCategory: Record<string, RetrievalSummary>;
    byDocumentTeam: Record<string, RetrievalSummary>;
    failedAtFive: number[];
  };
  refusal: {
    cases: number;
    withAnyResults: number;
    /** Top rerank score of each refusal question, for calibration. */
    topScores: Record<number, number | null>;
  };
  isolation: {
    searches: number;
    violations: { id: number; key: EvalKey; problems: string[] }[];
    perKey: Record<string, { searches: number; distinctDocuments: string[] }>;
  };
}

function toRow(chunk: KnowledgeChunk, rank: number): RetrievedRow {
  return {
    rank, docId: chunk.docId, documentTitle: chunk.documentTitle, version: chunk.version, sectionId: chunk.sectionId,
    sectionTitle: chunk.sectionTitle, score: Number(chunk.relevanceScore.toFixed(4)), team: chunk.team,
  };
}

function violations(key: EvalKey, chunks: KnowledgeChunk[], current: Map<string, SourceSection>): string[] {
  const problems: string[] = [];
  const readable = READABLE_TEAMS[key] as readonly string[];
  for (const chunk of chunks) {
    if (!readable.includes(chunk.team)) problems.push(`chunk of team ${chunk.team} (${chunk.docId}) returned to the ${key} key`);
    if (DOC_TEAMS[chunk.docId] !== undefined && !readable.includes(DOC_TEAMS[chunk.docId] as string)) problems.push(`restricted document ${chunk.docId} returned to the ${key} key`);
    const source = current.get(sectionKey(chunk.docId, chunk.sectionId));
    if (!source) problems.push(`${chunk.docId}/${chunk.sectionId} is not a current section`);
    else if (source.version !== chunk.version) problems.push(`${chunk.docId} returned at version ${chunk.version}, current is ${source.version}`);
    const named = findMarkers(`${chunk.docId} ${chunk.documentTitle} ${chunk.sectionTitle} ${chunk.content}`, restrictedMarkersFor(key));
    if (named.length > 0) problems.push(`result names restricted content for ${key}: ${named.join(", ")}`);
  }
  return problems;
}

/**
 * Retrieval evaluation, independent of generation: the real hybrid search + cross-encoder over
 * the real index, called with the scope issued for each key. Every one of the 44 questions is
 * also searched with the other two keys, which is the cross-scope isolation matrix.
 */
export async function runRetrievalEvaluation(existing?: EvalRuntime): Promise<RetrievalResult> {
  const config = loadEvaluationConfig();
  const { cases, answerKeySha256 } = loadEvaluationCases();
  const runtime = existing ?? (await createRuntime({ config }));
  try {
    const current = await loadSourceSections(runtime.db);
    const rows: CaseRetrieval[] = [];
    for (const testCase of cases) {
      for (const key of EVAL_KEYS) {
        const { results } = await runtime.knowledge.searchKnowledge({
          query: testCase.question, scope: runtime.contexts[key].scope, limit: RETRIEVAL_LIMIT,
        });
        const ranked = results.map((chunk, index) => toRow(chunk, index + 1));
        const answerable = testCase.behavior === "answer";
        rows.push({
          id: testCase.id, key, primary: key === testCase.key, category: testCase.category, behavior: testCase.behavior,
          results: ranked,
          sectionRank: answerable ? caseRank(ranked, testCase.citationGroups, "section") : null,
          documentRank: answerable ? caseRank(ranked, testCase.citationGroups, "document") : null,
          diagnosticRank: testCase.diagnosticAlternatives
            ? groupRank(ranked, { anyOf: testCase.diagnosticAlternatives }, "section")
            : null,
          topScore: ranked[0]?.score ?? null,
          relevantInTop: ranked.filter((r) => isRelevant(r, testCase.citationGroups, testCase.diagnosticAlternatives)).length,
          scopeViolations: violations(key, results, current),
        });
      }
    }

    // Official retrieval metrics: answerable questions, asked with the key the answer key names.
    const official = rows.filter((r) => r.primary && r.behavior === "answer");
    const records: RetrievalRecord[] = official.map((r) => ({
      id: r.id, key: r.key, category: r.category, subsectionCase: r.category !== "short-document",
      sectionRank: r.sectionRank, documentRank: r.documentRank,
    }));
    const teamOf = (id: number): string => {
      const testCase = cases.find((c) => c.id === id) as EvalCase;
      const ref = testCase.citationGroups.find((g) => !g.optional)?.anyOf[0];
      return (ref && DOC_TEAMS[ref.docId]) || "all";
    };

    const refusalRows = rows.filter((r) => r.primary && r.behavior === "refuse");
    const violationRows = rows.filter((r) => r.scopeViolations.length > 0);
    const perKey: RetrievalResult["isolation"]["perKey"] = {};
    for (const key of EVAL_KEYS) {
      const own = rows.filter((r) => r.key === key);
      perKey[key] = { searches: own.length, distinctDocuments: [...new Set(own.flatMap((r) => r.results.map((x) => x.docId)))].sort() };
    }

    const result: RetrievalResult = {
      meta: runMetadata(config, answerKeySha256),
      limit: RETRIEVAL_LIMIT,
      searches: rows.length,
      rows,
      summary: {
        answerable: summarize(records),
        byKey: breakdown(records, (r) => r.key),
        byCategory: breakdown(records, (r) => r.category),
        byDocumentTeam: breakdown(records, (r) => teamOf(r.id)),
        failedAtFive: records.filter((r) => r.sectionRank === null || r.sectionRank > 5).map((r) => r.id),
      },
      refusal: {
        cases: refusalRows.length,
        withAnyResults: refusalRows.filter((r) => r.results.length > 0).length,
        topScores: Object.fromEntries(refusalRows.map((r) => [r.id, r.topScore])),
      },
      isolation: {
        searches: rows.length,
        violations: violationRows.map((r) => ({ id: r.id, key: r.key, problems: r.scopeViolations })),
        perKey,
      },
    };
    saveResult(RESULT_FILES.retrieval, result);
    return result;
  } finally {
    if (!existing) await runtime.close();
  }
}
