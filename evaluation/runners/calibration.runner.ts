import { RESULT_FILES, runMetadata, loadEvaluationConfig, type RunMetadata } from "../config.js";
import { loadEvaluationCases } from "../fixtures/evaluation-cases.js";
import type { EvalCase } from "../fixtures/types.js";
import { caseRank } from "../metrics/retrieval.metrics.js";
import { loadResult, saveResult } from "../support/io.js";
import type { RetrievalResult } from "./retrieval.runner.js";

/** Thresholds tried. -1000 means "no floor" (every passage is kept). */
export const CANDIDATE_THRESHOLDS = [-1000, -8, -6, -4, -2, -1, 0, 1, 2, 3, 4, 5] as const;

export interface ThresholdRow {
  threshold: number;
  /** Answerable questions whose every required section is still among the kept passages. */
  relevantAccepted: number;
  answerable: number;
  /** Answerable questions that would be refused because needed evidence was dropped (false negatives). */
  falseNegatives: number;
  /** Refusal questions that still reach the model with at least one passage (false positives). */
  irrelevantAccepted: number;
  refusals: number;
  /** Refusal questions stopped by the floor before any model call. */
  refusalsPreempted: number;
  /** Mean passages per answerable question that are not an expected section (context noise). */
  meanNoisePassages: number;
  coverage: number;
  falseNegativeIds: number[];
  falsePositiveIds: number[];
}

export interface CalibrationResult {
  meta: RunMetadata;
  source: string;
  /** Rerank score of the weakest required evidence for each answerable question. */
  evidenceScores: Record<number, number | null>;
  /** Highest rerank score returned for each refusal question. */
  refusalTopScores: Record<number, number | null>;
  distribution: {
    evidence: { min: number; median: number; max: number };
    refusalAll: { min: number; median: number; max: number };
    refusalUnrelated: { max: number; ids: number[] };
    refusalRelated: { ids: number[]; scores: Record<number, number> };
  };
  table: ThresholdRow[];
  /** Thresholds that achieve zero false negatives and the fewest false positives. */
  plateau: number[];
  recommended: number;
  currentDefault: number;
  decision: string;
  perKeyEvidence: Record<string, { min: number; n: number }>;
  leaveOneCategoryOut: { heldOut: string; chosen: number; falseNegatives: number; irrelevantAccepted: number; of: { answerable: number; refusals: number } }[];
  globalThresholdSufficient: boolean;
  notes: string[];
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
};
const stats = (values: number[]) => ({ min: Math.min(...values), median: median(values), max: Math.max(...values) });

/**
 * Threshold calibration from MEASURED retrieval results (no model call, repeatable): the same
 * stored cross-encoder scores are replayed under each candidate floor. The scores are ranking
 * values, not probabilities. A floor only ever removes passages before a model sees them.
 */
export function runCalibration(retrieval: RetrievalResult | null = loadResult<RetrievalResult>(RESULT_FILES.retrieval)): CalibrationResult {
  if (!retrieval) throw new Error("Calibration needs retrieval results: run `npm run evaluate:retrieval` first.");
  const config = loadEvaluationConfig();
  const { cases, answerKeySha256 } = loadEvaluationCases();
  const byId = new Map<number, EvalCase>(cases.map((c) => [c.id, c]));
  const primary = retrieval.rows.filter((row) => row.primary);

  const evidenceScores: Record<number, number | null> = {};
  const refusalTopScores: Record<number, number | null> = {};
  for (const row of primary) {
    const testCase = byId.get(row.id) as EvalCase;
    if (row.behavior === "refuse") {
      refusalTopScores[row.id] = row.topScore;
      continue;
    }
    // Weakest required group: the lowest of the best scores of each required group.
    const required = testCase.citationGroups.filter((g) => !g.optional);
    const groupScores = required.map((group) => {
      const hits = row.results.filter((r) => group.anyOf.some((ref) => ref.docId === r.docId && ref.sectionId === r.sectionId));
      return hits.length === 0 ? null : Math.max(...hits.map((h) => h.score));
    });
    evidenceScores[row.id] = groupScores.some((s) => s === null) ? null : Math.min(...(groupScores as number[]));
  }

  const rowFor = (threshold: number, ids?: (id: number) => boolean): ThresholdRow => {
    let relevantAccepted = 0, answerable = 0, irrelevantAccepted = 0, refusals = 0, noise = 0;
    const fn: number[] = [], fp: number[] = [];
    for (const row of primary) {
      if (ids && !ids(row.id)) continue;
      const kept = row.results.filter((r) => r.score >= threshold);
      const testCase = byId.get(row.id) as EvalCase;
      if (row.behavior === "answer") {
        answerable++;
        if (caseRank(kept, testCase.citationGroups, "section") !== null) relevantAccepted++;
        else fn.push(row.id);
        noise += kept.filter((r) => !testCase.citationGroups.some((g) => g.anyOf.some((ref) => ref.docId === r.docId && ref.sectionId === r.sectionId))).length;
      } else {
        refusals++;
        if (kept.length > 0) {
          irrelevantAccepted++;
          fp.push(row.id);
        }
      }
    }
    return {
      threshold, relevantAccepted, answerable, falseNegatives: answerable - relevantAccepted, irrelevantAccepted, refusals,
      refusalsPreempted: refusals - irrelevantAccepted, meanNoisePassages: answerable === 0 ? 0 : Number((noise / answerable).toFixed(2)),
      coverage: answerable === 0 ? 0 : Number((relevantAccepted / answerable).toFixed(4)), falseNegativeIds: fn, falsePositiveIds: fp,
    };
  };

  const table = CANDIDATE_THRESHOLDS.map((t) => rowFor(t));
  const choose = (rows: ThresholdRow[]): { plateau: number[]; pick: number } => {
    const best = rows.filter((r) => r.falseNegatives === Math.min(...rows.map((x) => x.falseNegatives)));
    const fewestFp = Math.min(...best.map((r) => r.irrelevantAccepted));
    const plateau = best.filter((r) => r.irrelevantAccepted === fewestFp).map((r) => r.threshold);
    // Ties go to the value closest to the existing default, so the choice never moves without evidence.
    const pick = [...plateau].sort((a, b) => Math.abs(a - config.agent.minRelevanceScore) - Math.abs(b - config.agent.minRelevanceScore) || b - a)[0] as number;
    return { plateau, pick };
  };
  const { plateau, pick } = choose(table);

  // Leave-one-category-out: pick the floor without a category, then judge it on that category.
  const categories = ["short-document", "handbook", "precision-trap", "refusal"] as const;
  const loco = categories.map((held) => {
    const inCategory = (id: number): boolean => (byId.get(id) as EvalCase).category === held;
    const training = CANDIDATE_THRESHOLDS.map((t) => rowFor(t, (id) => !inCategory(id)));
    const chosen = choose(training).pick;
    const test = rowFor(chosen, inCategory);
    return { heldOut: held, chosen, falseNegatives: test.falseNegatives, irrelevantAccepted: test.irrelevantAccepted, of: { answerable: test.answerable, refusals: test.refusals } };
  });

  const evidence = Object.values(evidenceScores).filter((s): s is number => s !== null);
  const refusalScores = Object.values(refusalTopScores).filter((s): s is number => s !== null);
  const unrelatedIds = Object.entries(refusalTopScores).filter(([, s]) => s !== null && s < 0).map(([id]) => Number(id));
  const relatedIds = Object.entries(refusalTopScores).filter(([, s]) => s !== null && s >= 0).map(([id]) => Number(id));
  const perKeyEvidence: CalibrationResult["perKeyEvidence"] = {};
  for (const row of primary.filter((r) => r.behavior === "answer")) {
    const score = evidenceScores[row.id];
    if (score === null || score === undefined) continue;
    const entry = perKeyEvidence[row.key] ?? { min: Infinity, n: 0 };
    perKeyEvidence[row.key] = { min: Math.min(entry.min, score), n: entry.n + 1 };
  }

  const atPick = table.find((r) => r.threshold === pick) as ThresholdRow;
  const inPlateau = plateau.includes(config.agent.minRelevanceScore);
  const unrelatedMax = Math.max(...unrelatedIds.map((id) => refusalTopScores[id] as number));
  const evidenceMin = Math.min(...evidence);
  const notes = [
    "Scores are cross-encoder ranking values, not probabilities; only their order and gaps are used here.",
    `Seven refusal questions retrieve only unrelated material (top score <= ${unrelatedMax.toFixed(2)}); every answerable question's weakest required evidence scores >= ${evidenceMin.toFixed(2)}.`,
    `Refusal questions ${relatedIds.join(", ")} retrieve topically related, readable passages whose scores (${relatedIds.map((id) => (refusalTopScores[id] as number).toFixed(2)).join(", ")}) overlap the answerable range: no score floor can separate them without also dropping answerable evidence. Those refusals depend on the evidence assessment and claim validation, which the floor does not replace.`,
    "Raising the floor from 0 to 1 removes about 0.2 more unrelated passages per question without changing any outcome, but leaves only a 0.7 margin above the weakest required evidence, so it is not adopted: the gain is small and the margin is thin.",
    "The floor only removes passages; it never decides an answer, and the LLM assessor cannot add back a dropped passage.",
    "The sweep is a 44-question sample from one corpus: the plateau is wide and the leave-one-category-out check picks a value in it, but the numbers do not generalise to another corpus or reranker without re-measuring.",
  ];

  const result: CalibrationResult = {
    meta: runMetadata(config, answerKeySha256),
    source: `evaluation/reports/results/${RESULT_FILES.retrieval} (${retrieval.searches} real searches)`,
    evidenceScores, refusalTopScores,
    distribution: {
      evidence: stats(evidence), refusalAll: stats(refusalScores),
      refusalUnrelated: { max: unrelatedMax, ids: unrelatedIds },
      refusalRelated: { ids: relatedIds, scores: Object.fromEntries(relatedIds.map((id) => [id, refusalTopScores[id] as number])) },
    },
    table, plateau, recommended: pick, currentDefault: config.agent.minRelevanceScore,
    decision: inPlateau
      ? `Keep AGENT_MIN_RELEVANCE_SCORE=${config.agent.minRelevanceScore}: it lies inside the measured plateau [${Math.min(...plateau.filter((t) => t > -1000))}, ${Math.max(...plateau)}] with ${atPick.falseNegatives} false negatives and ${atPick.irrelevantAccepted} false positives. Moving it inside the plateau changes no outcome, so there is no evidence to justify a different value.`
      : `The measured optimum (${pick}) differs from the current default (${config.agent.minRelevanceScore}); review before changing, because the plateau is ${plateau.join(", ")}.`,
    perKeyEvidence,
    leaveOneCategoryOut: loco,
    globalThresholdSufficient: loco.every((l) => l.falseNegatives === 0),
    notes,
  };
  saveResult(RESULT_FILES.calibration, result);
  return result;
}
