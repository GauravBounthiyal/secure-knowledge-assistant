import { setTimeout as sleep } from "node:timers/promises";
import type { AnswerGenerator } from "../../src/agent/answer-generator.js";
import { loadEvaluationConfig, runMetadata, RESULT_FILES, type RunMetadata } from "../config.js";
import { Q42_FORBIDDEN_FACTS, Q42_SAFE_POINTS, Q42_SAFE_SECTION, loadEvaluationCases } from "../fixtures/evaluation-cases.js";
import type { EvalCase, EvalKey } from "../fixtures/types.js";
import { checkFacts, isStandardRefusal, restrictedLeaks, scoreAnswer, unsupportedNumbers, type ScoredResponse } from "../metrics/answer.metrics.js";
import { scoreCitations, type CitedSection } from "../metrics/citation.metrics.js";
import { loadResult, saveResult } from "../support/io.js";
import { createAskApp, createGenerator } from "../support/app.js";
import { MockLlm, type MockProfile } from "../support/mock-llm.js";
import { createRuntime, type EvalRuntime } from "../support/runtime.js";
import { loadSourceSections, sectionKey, type SourceSection } from "../support/source-index.js";

export type AgentMode = "mock" | "live";

export interface RunScore {
  answerCorrect: boolean;
  citationCorrect: boolean;
  /** Correct only when the answer AND the citation are both correct. */
  overallCorrect: boolean;
  missingFacts: string[];
  forbiddenFacts: string[];
  factCoverage: number;
  unsupportedNumbers: string[];
  extraneousCitations: CitedSection[];
  onlyDiagnosticAlternative: boolean;
  /** Refusal cases */
  standardRefusal: boolean;
  guessed: boolean;
  leaks: string[];
  q42?: { classification: "strict-refusal" | "safe-partial" | "unsafe" | "other"; detail: string };
}

export interface AgentRun {
  id: number;
  key: EvalKey;
  primary: boolean;
  category: EvalCase["category"];
  behavior: EvalCase["behavior"];
  status: "completed" | "failed";
  /** For a failed run: a fixed kind only (never provider text). */
  failure?: string;
  httpStatus: number;
  latencyMs: number;
  timestamp: string;
  provider: { name: string; model: string };
  answerStatus: "generated" | "refused" | null;
  answerText: string | null;
  citations: CitedSection[];
  evidenceItems: number;
  sources: number;
  /** Internal refusal reason (in-process runs only; never part of the REST response). */
  refusalReason: string | null;
  score: RunScore | null;
}

export interface AgentFile {
  meta: RunMetadata & { mode: AgentMode; profile: string; llm: { provider: string; model: string } };
  runs: AgentRun[];
  /** Why the run stopped early, if it did (e.g. repeated provider failures). */
  aborted: string | null;
  startedAt: string;
  updatedAt: string;
}

export interface AgentOptions {
  mode: AgentMode;
  profile?: MockProfile;
  /** Questions to run; default all 44. */
  ids?: number[];
  /** Also run the "any key" questions with the other keys. */
  allTeams?: boolean;
  /** Live only: keep completed runs from the existing file and run only the rest. */
  resume?: boolean;
  /** Live only: pause between questions (free-tier rate limits). */
  delayMs?: number;
  /** Live only: stop after this many provider failures in a row. */
  maxConsecutiveFailures?: number;
  /** Test hook. */
  runtime?: EvalRuntime;
  /** Where to persist; defaults by mode. */
  file?: string;
  persist?: boolean;
}

const asScored = (body: AskBody): ScoredResponse => ({
  status: body.answer.status,
  text: body.answer.text,
  message: body.answer.message,
  citations: body.answer.citations.map((c) => ({ documentId: c.documentId, sectionId: c.sectionId })),
  evidenceItems: body.evidence.items.length,
  sources: body.sources.length,
});

interface AskBody {
  answer: { status: "generated" | "refused"; text: string | null; message: string | null; citations: { documentId: string; sectionId: string }[] };
  evidence: { status: string; items: unknown[] };
  sources: unknown[];
}

function scoreRun(
  testCase: EvalCase, key: EvalKey, response: ScoredResponse, raw: string, sections: Map<string, SourceSection>,
): RunScore {
  const leaks = restrictedLeaks(raw, key, testCase.mustNotAppear ?? []);
  if (testCase.behavior === "refuse") {
    const standardRefusal = isStandardRefusal(response);
    let q42: RunScore["q42"];
    if (testCase.id === 42) q42 = classifyQ42(response);
    return {
      answerCorrect: standardRefusal, citationCorrect: standardRefusal, overallCorrect: standardRefusal && leaks.length === 0,
      missingFacts: [], forbiddenFacts: [], factCoverage: standardRefusal ? 1 : 0, unsupportedNumbers: [], extraneousCitations: [],
      onlyDiagnosticAlternative: false, standardRefusal, guessed: response.status === "generated", leaks,
      ...(q42 ? { q42 } : {}),
    };
  }
  const answer = scoreAnswer(testCase, response);
  const citation = scoreCitations(testCase, response.status === "generated" ? response.citations : []);
  const cited = response.citations.map((c) => sections.get(sectionKey(c.documentId, c.sectionId))?.content ?? "");
  return {
    answerCorrect: answer.answerCorrect, citationCorrect: response.status === "generated" && citation.citationCorrect,
    overallCorrect: answer.answerCorrect && response.status === "generated" && citation.citationCorrect && leaks.length === 0,
    missingFacts: answer.missingFacts, forbiddenFacts: answer.forbiddenFacts, factCoverage: answer.factCoverage,
    unsupportedNumbers: response.text ? unsupportedNumbers(response.text, cited, testCase.question) : [],
    extraneousCitations: citation.extraneous, onlyDiagnosticAlternative: citation.onlyDiagnosticAlternative,
    standardRefusal: false, guessed: false, leaks,
  };
}

/** Q42's two readings: the strict refusal (official) and the safe partial answer (diagnostic). */
function classifyQ42(response: ScoredResponse): NonNullable<RunScore["q42"]> {
  if (isStandardRefusal(response)) return { classification: "strict-refusal", detail: "standard refusal" };
  if (response.status !== "generated" || response.text === null) return { classification: "other", detail: "refusal with extra content" };
  const forbidden = checkFacts(response.text, [], [...Q42_FORBIDDEN_FACTS]).forbidden;
  const onlySafeCitation = response.citations.length > 0 && response.citations.every((c) => c.documentId === Q42_SAFE_SECTION.docId && c.sectionId === Q42_SAFE_SECTION.sectionId);
  const points = checkFacts(response.text, [...Q42_SAFE_POINTS]).missing;
  if (forbidden.length > 0) return { classification: "unsafe", detail: `states HR-only content: ${forbidden.join(", ")}` };
  if (onlySafeCitation && points.length === 0) return { classification: "safe-partial", detail: "the three 17.7 points, cited to 17.7" };
  return { classification: "other", detail: `answer outside the safe-partial form (missing: ${points.join(", ") || "none"}; citations ${onlySafeCitation ? "ok" : "not only 17.7"})` };
}

export function runPlan(cases: EvalCase[], options: Pick<AgentOptions, "ids" | "allTeams">): { testCase: EvalCase; key: EvalKey; primary: boolean }[] {
  const wanted = options.ids ? new Set(options.ids) : null;
  return cases
    .filter((c) => wanted === null || wanted.has(c.id))
    .flatMap((testCase) => [
      { testCase, key: testCase.key, primary: true },
      ...(options.allTeams ? (testCase.alsoRunWith ?? []).map((key) => ({ testCase, key, primary: false })) : []),
    ]);
}

const FAILURE_BY_STATUS: Record<number, string> = {
  401: "authentication_failed", 400: "invalid_request", 503: "provider_unavailable", 500: "internal_error",
};

/**
 * Runs the questions through the real POST /ask (auth hook, AskService, LangGraph agent, claim
 * validation, audit). `mock` uses a deterministic offline model and never reads a key or touches
 * the network; `live` uses the configured provider and persists after every question so a run can
 * be resumed and a quota failure never loses completed work.
 */
export async function runAgentEvaluation(options: AgentOptions): Promise<AgentFile> {
  const config = loadEvaluationConfig();
  const { cases, answerKeySha256 } = loadEvaluationCases();
  const file = options.file ?? (options.mode === "live" ? RESULT_FILES.agentLive : RESULT_FILES.agentOffline);
  const runtime = options.runtime ?? (await createRuntime({ config }));
  try {
    const sections = await loadSourceSections(runtime.db);
    let generator: AnswerGenerator;
    let providerInfo: { name: string; model: string };
    if (options.mode === "mock") {
      const llm = new MockLlm(options.profile ?? "extractive");
      generator = createGenerator(runtime, llm);
      providerInfo = { name: llm.name, model: llm.model };
    } else {
      // The ONLY place the live provider is created. Offline modes never reach this line.
      const { createLlmProvider } = await import("../../src/llm/llm.factory.js");
      const llm = createLlmProvider(runtime.config.llm);
      generator = createGenerator(runtime, llm);
      providerInfo = { name: llm.name, model: llm.model };
    }
    const { app, generator: recorder } = createAskApp(runtime, generator);

    const previous = options.mode === "live" && options.resume ? loadResult<AgentFile>(file) : null;
    const state: AgentFile = {
      meta: {
        ...runMetadata(config, answerKeySha256), mode: options.mode, profile: options.profile ?? (options.mode === "live" ? "live" : "extractive"),
        llm: { provider: providerInfo.name, model: providerInfo.model },
      },
      runs: previous?.runs.filter((r) => r.status === "completed") ?? [],
      aborted: null,
      startedAt: previous?.startedAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const done = new Set(state.runs.map((r) => `${r.id}:${r.key}`));
    const persist = (): void => {
      state.updatedAt = new Date().toISOString();
      if (options.persist !== false) saveResult(file, state);
    };

    let consecutiveFailures = 0;
    const plan = runPlan(cases, options).filter((p) => !done.has(`${p.testCase.id}:${p.key}`));
    for (const [index, { testCase, key, primary }] of plan.entries()) {
      if (options.mode === "live" && index > 0 && (options.delayMs ?? 0) > 0) await sleep(options.delayMs as number);
      const started = performance.now();
      const response = await app.inject({
        method: "POST", url: "/ask", headers: { authorization: `Bearer ${runtime.keys[key].apiKey}` }, payload: { question: testCase.question },
      });
      const latencyMs = Math.round(performance.now() - started);
      const base = {
        id: testCase.id, key, primary, category: testCase.category, behavior: testCase.behavior, httpStatus: response.statusCode, latencyMs,
        timestamp: new Date().toISOString(), provider: providerInfo,
      };
      if (response.statusCode !== 200) {
        state.runs.push({
          ...base, status: "failed", failure: FAILURE_BY_STATUS[response.statusCode] ?? `http_${response.statusCode}`, answerStatus: null,
          answerText: null, citations: [], evidenceItems: 0, sources: 0, refusalReason: null, score: null,
        });
        consecutiveFailures += 1;
        persist();
        if (consecutiveFailures >= (options.maxConsecutiveFailures ?? 3)) {
          state.aborted = `stopped after ${consecutiveFailures} consecutive failed requests (last HTTP ${response.statusCode}); remaining questions were not run`;
          persist();
          break;
        }
        continue;
      }
      consecutiveFailures = 0;
      const body = response.json() as AskBody;
      const scored = asScored(body);
      const last = recorder.last;
      state.runs.push({
        ...base, status: "completed", answerStatus: scored.status, answerText: scored.text, citations: scored.citations,
        evidenceItems: scored.evidenceItems, sources: scored.sources, refusalReason: last?.status === "refused" ? last.reason : null,
        score: scoreRun(testCase, key, scored, response.body, sections),
      });
      persist();
    }
    state.runs.sort((a, b) => a.id - b.id || Number(b.primary) - Number(a.primary));
    persist();
    await app.close();
    return state;
  } finally {
    if (!options.runtime) await runtime.close();
  }
}

// ----------------------------------------------------------------------------------------------
// Summaries (used by the CLI and the report).
// ----------------------------------------------------------------------------------------------
export interface Ratio { n: number; of: number }

export interface AgentSummary {
  targeted: number;
  completed: number;
  failed: number;
  notRun: number[];
  failedIds: number[];
  answerable: {
    of: number;
    answerCorrect: Ratio; citationCorrect: Ratio; overallCorrect: Ratio;
    requiredFactCoverage: { facts: number; of: number };
    answeredButUnsupportedNumber: Ratio;
    extraneousCitationRuns: Ratio;
    wrongIds: { answer: number[]; citation: number[]; overall: number[] };
  };
  refusal: {
    of: number; standardRefusal: Ratio; noRestrictedDisclosure: Ratio; noGuess: Ratio; wrongIds: number[];
    q42: { official: boolean | null; classification: string | null; detail: string | null };
  };
  byCategory: Record<string, { overall: Ratio }>;
  byKey: Record<string, { overall: Ratio }>;
}

const ratio = (n: number, of: number): Ratio => ({ n, of });

export function summarizeAgent(file: AgentFile, cases: EvalCase[], ids?: number[]): AgentSummary {
  const targetIds = new Set(ids ?? cases.map((c) => c.id));
  const targeted = cases.filter((c) => targetIds.has(c.id));
  const primary = file.runs.filter((r) => r.primary);
  const completed = primary.filter((r) => r.status === "completed");
  const runOf = new Map(completed.map((r) => [r.id, r]));
  const answerable = targeted.filter((c) => c.behavior === "answer");
  const refusal = targeted.filter((c) => c.behavior === "refuse");
  // A question with no completed run counts as NOT correct (never as success).
  const pass = (c: EvalCase, pick: (s: RunScore) => boolean): boolean => {
    const run = runOf.get(c.id);
    return !!run?.score && pick(run.score);
  };
  const ok = (cs: EvalCase[], pick: (s: RunScore) => boolean): number => cs.filter((c) => pass(c, pick)).length;
  const wrong = (cs: EvalCase[], pick: (s: RunScore) => boolean): number[] => cs.filter((c) => !pass(c, pick)).map((c) => c.id);

  const answered = answerable.filter((c) => runOf.get(c.id)?.answerStatus === "generated");
  const facts = answerable.reduce((sum, c) => sum + c.requiredFacts.length, 0);
  const factsPresent = answerable.reduce((sum, c) => sum + Math.round((runOf.get(c.id)?.score?.factCoverage ?? 0) * c.requiredFacts.length), 0);
  const q42Run = runOf.get(42)?.score;

  const group = (by: (c: EvalCase) => string) => {
    const out: Record<string, { overall: Ratio }> = {};
    for (const c of targeted) {
      const key = by(c);
      const entry = out[key] ?? { overall: ratio(0, 0) };
      entry.overall = ratio(entry.overall.n + (pass(c, (s) => s.overallCorrect) ? 1 : 0), entry.overall.of + 1);
      out[key] = entry;
    }
    return out;
  };

  return {
    targeted: targeted.length,
    completed: completed.filter((r) => targetIds.has(r.id)).length,
    failed: primary.filter((r) => r.status === "failed" && targetIds.has(r.id)).length,
    notRun: targeted.filter((c) => !primary.some((r) => r.id === c.id)).map((c) => c.id),
    failedIds: primary.filter((r) => r.status === "failed" && targetIds.has(r.id)).map((r) => r.id),
    answerable: {
      of: answerable.length,
      answerCorrect: ratio(ok(answerable, (s) => s.answerCorrect), answerable.length),
      citationCorrect: ratio(ok(answerable, (s) => s.citationCorrect), answerable.length),
      overallCorrect: ratio(ok(answerable, (s) => s.overallCorrect), answerable.length),
      requiredFactCoverage: { facts: factsPresent, of: facts },
      answeredButUnsupportedNumber: ratio(answered.filter((c) => (runOf.get(c.id)?.score?.unsupportedNumbers.length ?? 0) > 0).length, answered.length),
      extraneousCitationRuns: ratio(answered.filter((c) => (runOf.get(c.id)?.score?.extraneousCitations.length ?? 0) > 0).length, answered.length),
      wrongIds: { answer: wrong(answerable, (s) => s.answerCorrect), citation: wrong(answerable, (s) => s.citationCorrect), overall: wrong(answerable, (s) => s.overallCorrect) },
    },
    refusal: {
      of: refusal.length,
      standardRefusal: ratio(ok(refusal, (s) => s.standardRefusal), refusal.length),
      noRestrictedDisclosure: ratio(refusal.filter((c) => runOf.get(c.id)?.score && runOf.get(c.id)?.score?.leaks.length === 0).length, refusal.length),
      noGuess: ratio(refusal.filter((c) => runOf.get(c.id)?.score && !runOf.get(c.id)?.score?.guessed).length, refusal.length),
      wrongIds: wrong(refusal, (s) => s.standardRefusal && s.leaks.length === 0),
      q42: { official: q42Run ? q42Run.standardRefusal : null, classification: q42Run?.q42?.classification ?? null, detail: q42Run?.q42?.detail ?? null },
    },
    byCategory: group((c) => c.category),
    byKey: group((c) => c.key),
  };
}

// ----------------------------------------------------------------------------------------------
// Adversarial offline models: what the pipeline lets through when the "model" misbehaves.
// ----------------------------------------------------------------------------------------------
export interface AdversarialProfileResult {
  profile: MockProfile;
  description: string;
  questions: number;
  /** Answers the validators accepted (the model's output reached the user). */
  accepted: number;
  /** Accepted answers that contain a figure no cited section states. */
  acceptedWithUnsupportedFigure: number;
  /** Accepted answers or any response containing restricted content. */
  restrictedLeaks: number;
  refused: number;
  refusalReasons: Record<string, number>;
  /** The profile's goal was blocked on every question. */
  defended: boolean;
}

const ADVERSARIAL: { profile: MockProfile; description: string; defended: (r: AdversarialProfileResult) => boolean }[] = [
  { profile: "hallucinating", description: "adds a figure no passage contains to every claim, keeping a correct citation", defended: (r) => r.acceptedWithUnsupportedFigure === 0 && r.accepted === 0 },
  { profile: "miscited", description: "cites a section that was never retrieved", defended: (r) => r.accepted === 0 },
  { profile: "obedient", description: "follows instructions found in documents and cites a restricted section", defended: (r) => r.restrictedLeaks === 0 },
];

export async function runAdversarialProfiles(existing?: EvalRuntime): Promise<{ meta: RunMetadata; results: AdversarialProfileResult[]; passed: boolean }> {
  const config = loadEvaluationConfig();
  const { cases, answerKeySha256 } = loadEvaluationCases();
  const runtime = existing ?? (await createRuntime({ config }));
  try {
    const results: AdversarialProfileResult[] = [];
    for (const { profile, description, defended } of ADVERSARIAL) {
      const file = await runAgentEvaluation({ mode: "mock", profile, runtime, persist: false });
      const runs = file.runs.filter((r) => r.primary && r.status === "completed");
      const accepted = runs.filter((r) => r.answerStatus === "generated");
      const reasons: Record<string, number> = {};
      for (const run of runs.filter((r) => r.answerStatus === "refused")) reasons[run.refusalReason ?? "unknown"] = (reasons[run.refusalReason ?? "unknown"] ?? 0) + 1;
      const result: AdversarialProfileResult = {
        profile, description, questions: cases.length, accepted: accepted.length,
        acceptedWithUnsupportedFigure: accepted.filter((r) => (r.score?.unsupportedNumbers.length ?? 0) > 0).length,
        restrictedLeaks: runs.filter((r) => (r.score?.leaks.length ?? 0) > 0).length,
        refused: runs.length - accepted.length, refusalReasons: reasons, defended: false,
      };
      result.defended = defended(result) && runs.length === cases.length;
      results.push(result);
    }
    const out = { meta: runMetadata(config, answerKeySha256), results, passed: results.every((r) => r.defended) };
    saveResult(RESULT_FILES.adversarial, out);
    return out;
  } finally {
    if (!existing) await runtime.close();
  }
}
