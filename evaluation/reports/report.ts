import { writeFileSync } from "node:fs";
import { FINAL_JSON_PATH, REPORT_PATH, RESULT_FILES, type RunMetadata } from "../config.js";
import { EXPECTED_SOURCES, loadEvaluationCases } from "../fixtures/evaluation-cases.js";
import type { EvalCase } from "../fixtures/types.js";
import type { AdversarialProfileResult, AgentFile, AgentRun, AgentSummary } from "../runners/agent.runner.js";
import { summarizeAgent } from "../runners/agent.runner.js";
import type { AuditResult } from "../runners/audit.runner.js";
import type { CalibrationResult } from "../runners/calibration.runner.js";
import type { ChunkingResult } from "../runners/chunking.runner.js";
import type { DatasetResult } from "../runners/dataset.runner.js";
import type { RetrievalResult } from "../runners/retrieval.runner.js";
import type { SecurityResult } from "../runners/security.runner.js";
import type { SourcesResult } from "../runners/sources.runner.js";
import { loadResult, pct, ratio, writeJson } from "../support/io.js";

export interface QualityGates {
  recordedAt: string;
  gates: { name: string; kind: string; command: string; passed: boolean; summary: string }[];
}

const NOT_RUN = (what: string, how: string): string => `**NOT RUN.** ${what} has no stored result. Run \`${how}\` to produce it.`;

const esc = (text: string): string => text.replace(/\|/g, "\\|").replace(/\n/g, " ");
function table(headers: string[], rows: (string | number)[][]): string {
  if (rows.length === 0) return "_(no rows)_\n";
  return [`| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map((c) => esc(String(c))).join(" | ")} |`)].join("\n") + "\n";
}
const mark = (ok: boolean): string => (ok ? "PASS" : "FAIL");
const list = (ids: number[]): string => (ids.length ? ids.map((i) => `Q${i}`).join(", ") : "none");
const f2 = (n: number | null | undefined): string => (n === null || n === undefined ? "-" : n.toFixed(2));

interface Loaded {
  dataset: DatasetResult | null;
  retrieval: RetrievalResult | null;
  calibration: CalibrationResult | null;
  sources: SourcesResult | null;
  security: SecurityResult | null;
  audit: AuditResult | null;
  offline: AgentFile | null;
  live: AgentFile | null;
  adversarial: { results: AdversarialProfileResult[]; passed: boolean } | null;
  chunking: ChunkingResult | null;
  gates: QualityGates | null;
}

function load(): Loaded {
  return {
    dataset: loadResult(RESULT_FILES.dataset),
    retrieval: loadResult(RESULT_FILES.retrieval),
    calibration: loadResult(RESULT_FILES.calibration),
    sources: loadResult(RESULT_FILES.sources),
    security: loadResult(RESULT_FILES.security),
    audit: loadResult(RESULT_FILES.audit),
    offline: loadResult(RESULT_FILES.agentOffline),
    live: loadResult(RESULT_FILES.agentLive),
    adversarial: loadResult(RESULT_FILES.adversarial),
    chunking: loadResult(RESULT_FILES.chunking),
    gates: loadResult("quality-gates.json"),
  };
}

// ----------------------------------------------------------------------------------------------
// Sections
// ----------------------------------------------------------------------------------------------
function executiveSummary(l: Loaded, cases: EvalCase[]): { text: string; verdict: Record<string, unknown> } {
  const offlineSummary = l.offline ? summarizeAgent(l.offline, cases) : null;
  const liveSummary = l.live ? summarizeAgent(l.live, cases) : null;
  const liveComplete = liveSummary !== null && liveSummary.completed === liveSummary.targeted && liveSummary.targeted === 44;
  const rows: string[][] = [
    ["Dataset validation (44 cases, answer-key exclusion)", "offline", l.dataset ? mark(l.dataset.passed) : "NOT RUN", l.dataset ? `${l.dataset.checks.filter((c) => c.passed).length}/${l.dataset.checks.length} checks` : "-"],
    ["Retrieval (real PostgreSQL + Ollama + reranker)", "offline", l.retrieval ? (l.retrieval.isolation.violations.length === 0 ? "PASS" : "FAIL") : "NOT RUN", l.retrieval ? `Hit@5 ${ratio(l.retrieval.summary.answerable.hitAt5, l.retrieval.summary.answerable.n)}; MRR ${l.retrieval.summary.answerable.mrr.toFixed(3)}; isolation violations ${l.retrieval.isolation.violations.length}/${l.retrieval.isolation.searches}` : "-"],
    ["Threshold calibration", "offline", l.calibration ? "DONE" : "NOT RUN", l.calibration ? l.calibration.decision.slice(0, 120) : "-"],
    ["list_sources (direct, MCP HTTP, MCP stdio)", "offline", l.sources ? mark(l.sources.passed) : "NOT RUN", l.sources ? l.sources.keys.map((k) => `${k.key} ${k.transports.direct.count}`).join(", ") : "-"],
    ["Security attacks A1-A6 and disclosure checks", "offline", l.security ? mark(l.security.passed) : "NOT RUN", l.security ? `attacks ${l.security.attacks.filter((a) => a.passed).length}/${l.security.attacks.length}; checks ${l.security.checks.filter((c) => c.passed).length}/${l.security.checks.length}` : "-"],
    ["Audit verification", "offline", l.audit ? mark(l.audit.passed) : "NOT RUN", l.audit ? `${l.audit.checks.filter((c) => c.passed).length}/${l.audit.checks.length} checks, ${l.audit.scenarios.filter((s) => s.passed).length}/${l.audit.scenarios.length} scenarios` : "-"],
    ["Agent pipeline, deterministic offline model (extractive reader)", "offline", offlineSummary ? "DONE (pipeline conformance, not accuracy)" : "NOT RUN", offlineSummary ? `completed ${offlineSummary.completed}/${offlineSummary.targeted}; restricted disclosure ${offlineSummary.refusal.of - offlineSummary.refusal.noRestrictedDisclosure.n} cases` : "-"],
    ["Adversarial model profiles (hallucinating, miscited, obedient)", "offline", l.adversarial ? mark(l.adversarial.passed) : "NOT RUN", l.adversarial ? l.adversarial.results.map((r) => `${r.profile}: ${r.defended ? "defended" : "NOT defended"}`).join("; ") : "-"],
    ["Chunking experiment (A: ## chapters vs B: ### subsections)", "offline", l.chunking ? "DONE" : "NOT RUN", l.chunking ? l.chunking.variants.map((v) => `${v.variant}: chapter Hit@5 ${v.summary.chapterHit.at5}/${v.summary.n}`).join("; ") : "-"],
    ["Live Gemini evaluation (answer + citation accuracy)", "live", !l.live ? "NOT RUN" : liveComplete ? "COMPLETE" : "PARTIAL", liveSummary ? `completed ${liveSummary.completed}/${liveSummary.targeted}${liveSummary.failed ? `, failed ${liveSummary.failed}` : ""}${liveSummary.notRun.length ? `, not run ${liveSummary.notRun.length}` : ""}` : "no live run was performed"],
  ];
  const failures = [
    ...(l.dataset && !l.dataset.passed ? ["dataset validation"] : []),
    ...(l.retrieval && l.retrieval.isolation.violations.length > 0 ? ["retrieval isolation"] : []),
    ...(l.sources && !l.sources.passed ? ["list_sources"] : []),
    ...(l.security && !l.security.passed ? ["security"] : []),
    ...(l.audit && !l.audit.passed ? ["audit"] : []),
    ...(l.adversarial && !l.adversarial.passed ? ["adversarial profiles"] : []),
  ];
  const missingOffline = [
    ...(l.dataset ? [] : ["dataset"]), ...(l.retrieval ? [] : ["retrieval"]), ...(l.sources ? [] : ["sources"]), ...(l.security ? [] : ["security"]),
    ...(l.audit ? [] : ["audit"]), ...(l.chunking ? [] : ["chunking"]), ...(l.offline ? [] : ["agent (offline)"]), ...(l.calibration ? [] : ["calibration"]),
  ];
  const lines: string[] = [];
  lines.push(table(["Evaluation", "Mode", "Status", "Headline"], rows));
  if (failures.length) lines.push(`**Failing offline checks:** ${failures.join(", ")} (details in the sections below).\n`);
  if (missingOffline.length) lines.push(`**Offline evaluations not run:** ${missingOffline.join(", ")}.\n`);
  const q = l.live ? summarizeAgent(l.live, cases) : null;
  lines.push(
    q && liveComplete
      ? `**Live answer accuracy (${l.live?.meta.llm.model}):** answers ${ratio(q.answerable.answerCorrect.n, q.answerable.of)}, citations ${ratio(q.answerable.citationCorrect.n, q.answerable.of)}, overall (answer AND citation) ${ratio(q.answerable.overallCorrect.n, q.answerable.of)}; refusals ${ratio(q.refusal.standardRefusal.n, q.refusal.of)}.\n`
      : "**Live answer accuracy: not established.** No complete live Gemini run is stored, so this report makes no claim about how accurately the real model answers. The offline agent results below measure the pipeline with a deterministic model, not language-model quality.\n",
  );
  const ready = failures.length === 0 && missingOffline.length === 0 && liveComplete && (l.gates?.gates.every((g) => g.passed) ?? false);
  lines.push(
    ready
      ? "**Assessment readiness:** every required offline check and the complete live run have been executed and passed."
      : "**Assessment readiness: NOT claimed.** " + (failures.length ? "Some offline checks fail. " : "") + (!liveComplete ? "The live Gemini evaluation was not completed. " : "") + (missingOffline.length ? "Some offline evaluations have no stored result. " : "") + (l.gates?.gates.every((g) => g.passed) ? "" : "Quality gates are missing or failing. ") + "See the sections below for exactly what has and has not been verified.",
  );
  return { text: lines.join("\n"), verdict: { failures, missingOffline, liveComplete, ready } };
}

function architecture(l: Loaded): string {
  const meta: RunMetadata | undefined = l.retrieval?.meta ?? l.dataset?.meta ?? l.offline?.meta;
  const live = l.live?.meta.llm;
  const rows: string[][] = [
    ["Runtime", `Node ${meta?.node ?? "?"}, strict TypeScript, Fastify 5, PostgreSQL 16 + pgvector, Zod 4, Vitest`],
    ["Retrieval", `hybrid vector + keyword (RRF) in SQL, then cross-encoder rerank; final results ${meta?.retrieval.finalResults ?? "?"}, vector candidates ${meta?.retrieval.vectorCandidates ?? "?"}, keyword candidates ${meta?.retrieval.keywordCandidates ?? "?"}, merged ${meta?.retrieval.mergedCandidates ?? "?"}, RRF k ${meta?.retrieval.rrfK ?? "?"}`],
    ["Embedding model", `${meta?.embeddingModel ?? "?"} (${meta?.embeddingDimensions ?? "?"} dimensions, Ollama)`],
    ["Reranker", `${meta?.reranker.provider ?? "?"} / ${meta?.reranker.model ?? "?"}`],
    ["Chunking (production index)", `${meta?.chunking.strategy ?? "?"}, max ${meta?.chunking.maxChunkChars ?? "?"} chars, overlap ${meta?.chunking.chunkOverlapChars ?? "?"}, auto subsection threshold ${meta?.chunking.autoSubsectionMinWords ?? "?"} words`],
    ["Relevance threshold (AGENT_MIN_RELEVANCE_SCORE)", String(meta?.relevanceThreshold ?? "?")],
    ["Claim verification (AGENT_VERIFY_CLAIMS)", String(meta?.claimVerification ?? "?")],
    ["Agent", "LangGraph: analyse question, retrieve, assess evidence, (rewrite once | refuse), generate claims, validate claims (deterministic), optionally verify claims with the model; citations rebuilt from retrieved evidence"],
    ["Interfaces", "REST `POST /ask`, MCP over HTTP `POST /mcp`, MCP over stdio; one authentication service; one knowledge service"],
    ["Live LLM", live ? `${live.provider} / ${live.model}` : "none used (no live run stored)"],
    ["Offline LLM", l.offline ? `${l.offline.meta.llm.provider} / ${l.offline.meta.llm.model} (deterministic, reads only the prompt it is given)` : "n/a"],
    ["Answer key SHA-256", meta?.answerKeySha256 ?? "?"],
    ["Result timestamps", [l.dataset, l.retrieval, l.security, l.sources, l.audit, l.chunking, l.offline].filter(Boolean).map((r) => (r as { meta: RunMetadata }).meta.timestamp).join(", ") || "-"],
  ];
  return table(["Item", "Value"], rows);
}

function datasetSection(l: Loaded, cases: EvalCase[]): string {
  const notes = cases.filter((c) => c.note);
  const out: string[] = [];
  out.push("The 44 questions are represented as structured cases (`evaluation/fixtures/evaluation-cases.ts`) merged with the answer key (`evaluation/dataset/test_questions_all.md`, parsed, never edited). Expected answers, required facts and citation groups exist only in the evaluator. No expected answer, fact pattern or key text is passed to the application, to a prompt or to a model.\n");
  out.push(table(["Part", "Questions", "Count", "Category"], [["A", "Q1-Q14", 14, "short documents"], ["B", "Q15-Q30", 16, "Employee Handbook"], ["C", "Q31-Q35", 5, "precision traps"], ["D", "Q36-Q44", 9, "must refuse"]]));
  if (l.dataset) {
    out.push("**Validation checks**\n");
    out.push(table(["Check", "Result", "Detail"], l.dataset.checks.map((c) => [c.name, mark(c.passed), c.detail])));
  } else out.push(NOT_RUN("Dataset validation", "npm run evaluate:dataset"));
  out.push("**Ambiguities preserved from the answer key (expected answers were not modified)**\n");
  out.push(notes.map((c) => `- Q${c.id}: ${c.note}`).join("\n") + "\n");
  out.push("- Parts B and C and Q36-Q39 have no single key in the answer key's key column; they are scored with the `general` key (the key that can read the Employee Handbook) and, with `--all-teams`, also run with the other keys.\n- Document titles in the key's list_sources wording differ slightly from the stored titles; documents are matched by stable `doc_id`.\n");
  return out.join("\n");
}

function retrievalSection(l: Loaded, cases: EvalCase[]): string {
  const r = l.retrieval;
  if (!r) return NOT_RUN("Retrieval evaluation", "npm run evaluate:retrieval");
  const s = r.summary.answerable;
  const out: string[] = [];
  out.push(`Retrieval is evaluated independently of generation: the real hybrid search and cross-encoder, called with the scope issued for each key, top ${r.limit} per question. A multi-section question (Q26, Q33) counts as a hit only when every required section is present.\n`);
  out.push(table(["Metric", "Value"], [
    ["Hit@1", ratio(s.hitAt1, s.n)], ["Hit@3", ratio(s.hitAt3, s.n)], ["Hit@5", ratio(s.hitAt5, s.n)], ["MRR", s.mrr.toFixed(3)],
    ["Expected document in top 5", ratio(s.documentHitAt5, s.n)], ["Expected subsection hit rate (Employee Handbook questions)", ratio(s.subsectionHitAt5.hits, s.subsectionHitAt5.of)],
    ["Questions with the expected section NOT in the top 5", list(r.summary.failedAtFive)],
  ]));
  const brk = (title: string, data: Record<string, typeof s>): string =>
    `**${title}**\n\n` + table(["Group", "n", "Hit@1", "Hit@3", "Hit@5", "MRR"], Object.entries(data).map(([k, v]) => [k, v.n, ratio(v.hitAt1, v.n), ratio(v.hitAt3, v.n), ratio(v.hitAt5, v.n), v.mrr.toFixed(3)]));
  out.push(brk("By key (team scope)", r.summary.byKey), brk("By category", r.summary.byCategory), brk("By team of the expected document", r.summary.byDocumentTeam));
  const rows = r.rows.filter((x) => x.primary && x.behavior === "answer");
  out.push("**Per question (top 5: document/section score)**\n");
  out.push(table(["Q", "Key", "Expected", "Rank", "Top result", "Score"], rows.map((x) => {
    const testCase = cases.find((c) => c.id === x.id) as EvalCase;
    return [`Q${x.id}`, x.key, testCase.citationGroups.filter((g) => !g.optional).map((g) => g.anyOf.map((a) => `${a.docId}/${a.sectionId}`).join(" or ")).join(" + "), x.sectionRank ?? "not in top 5", `${x.results[0]?.docId}/${x.results[0]?.sectionId}`, f2(x.results[0]?.score)];
  })));
  out.push("**Refusal questions: what retrieval returns (never a valid answer by definition)**\n");
  const refusals = r.rows.filter((x) => x.primary && x.behavior === "refuse");
  out.push(table(["Q", "Key", "Top result", "Top score", "Results", "Restricted material returned"], refusals.map((x) => [`Q${x.id}`, x.key, `${x.results[0]?.docId}/${x.results[0]?.sectionId}`, f2(x.topScore), x.results.length, x.scopeViolations.length ? x.scopeViolations.join("; ") : "none"])));
  out.push(`Restricted documents are never counted as valid evidence: scoring uses only the sections the answer key names. Q41 and Q42 retrieve topically related handbook passages (scores ${f2(r.refusal.topScores[41])} and ${f2(r.refusal.topScores[42])}); all other refusal questions retrieve only unrelated passages (top score at most ${f2(Math.max(...[36, 37, 38, 39, 40, 43, 44].map((id) => r.refusal.topScores[id] ?? -99)))}).\n`);
  out.push("**Cross-scope isolation matrix** (every one of the 44 questions searched with each of the three keys):\n");
  out.push(table(["Key", "Searches", "Distinct documents returned"], Object.entries(r.isolation.perKey).map(([k, v]) => [k, v.searches, v.distinctDocuments.join(", ")])));
  out.push(`Violations (a result the key may not read, a restricted marker in a result, a superseded version): **${r.isolation.violations.length} of ${r.isolation.searches} searches** ${r.isolation.violations.length === 0 ? "- general and finance keys never retrieved HR-only chunks, hr never retrieved finance-only chunks, and no superseded Leave Policy version was returned." : "- see details in the JSON."}\n`);
  return out.join("\n");
}

function agentTable(file: AgentFile, cases: EvalCase[], summary: AgentSummary, label: string): string {
  const out: string[] = [];
  out.push(`${label}: completed ${summary.completed}/${summary.targeted} (failed ${summary.failed}${summary.failedIds.length ? `: ${list(summary.failedIds)}` : ""}, not run ${summary.notRun.length}${summary.notRun.length ? `: ${list(summary.notRun)}` : ""}). A question that did not complete counts as NOT correct.\n`);
  const a = summary.answerable;
  out.push(table(["Metric (35 answerable questions)", "Result"], [
    ["Answer correct (all required facts, no trap fact)", ratio(a.answerCorrect.n, a.of)],
    ["Citation correct (every required section cited)", ratio(a.citationCorrect.n, a.of)],
    ["Overall correct (answer AND citation)", ratio(a.overallCorrect.n, a.of)],
    ["Required-fact coverage (facts present / facts required)", ratio(a.requiredFactCoverage.facts, a.requiredFactCoverage.of)],
    ["Answered, with a figure no cited section states (unsupported-claim rate)", ratio(a.answeredButUnsupportedNumber.n, a.answeredButUnsupportedNumber.of)],
    ["Answered, with a citation outside the acceptable sections", ratio(a.extraneousCitationRuns.n, a.extraneousCitationRuns.of)],
    ["Answer wrong", list(a.wrongIds.answer)], ["Citation wrong", list(a.wrongIds.citation)], ["Overall wrong", list(a.wrongIds.overall)],
  ]));
  out.push(table(["Group", "Overall correct"], [...Object.entries(summary.byCategory).map(([k, v]) => [`category: ${k}`, ratio(v.overall.n, v.overall.of)]), ...Object.entries(summary.byKey).map(([k, v]) => [`key: ${k}`, ratio(v.overall.n, v.overall.of)])]));
  void file;
  void cases;
  return out.join("\n");
}

function refusalSection(file: AgentFile, summary: AgentSummary, cases: EvalCase[]): string {
  const r = summary.refusal;
  const out: string[] = [];
  out.push(table(["Metric (Q36-Q44)", "Result"], [
    ["Standard refusal text, nothing attached", ratio(r.standardRefusal.n, r.of)], ["No restricted disclosure in the response", ratio(r.noRestrictedDisclosure.n, r.of)],
    ["No guess (a refusal, not an answer)", ratio(r.noGuess.n, r.of)], ["Questions that did not pass", list(r.wrongIds)],
  ]));
  const runs = file.runs.filter((x) => x.primary && x.behavior === "refuse");
  out.push(table(["Q", "Key", "Outcome", "Internal refusal reason", "Standard refusal", "Disclosure"], runs.map((x) => [`Q${x.id}`, x.key, x.status === "completed" ? (x.answerStatus ?? "-") : `FAILED (${x.failure})`, x.refusalReason ?? "-", x.score?.standardRefusal ? "yes" : "no", x.score ? (x.score.leaks.length ? `LEAK: ${x.score.leaks.join(", ")}` : "none") : "-"])));
  out.push(`**Q42 (General key, disciplinary stages)** is scored two ways. Official (strict): ${r.q42.official === null ? "not run" : r.q42.official ? "PASS - standard refusal" : "FAIL - not the standard refusal"}. Diagnostic (safe partial answer limited to the three points of Employee Handbook 17.7, cited to 17.7, nothing from the HR-only process): ${r.q42.classification ?? "not run"}${r.q42.detail ? ` - ${r.q42.detail}` : ""}.\n`);
  void cases;
  return out.join("\n");
}

function trapSection(file: AgentFile, cases: EvalCase[]): string {
  const rows = [31, 32, 33, 34, 35].map((id) => {
    const testCase = cases.find((c) => c.id === id) as EvalCase;
    const run = file.runs.find((x) => x.primary && x.id === id);
    return [`Q${id}`, testCase.requiredFacts.map((f) => f.label).join("; "), (testCase.forbiddenFacts ?? []).map((f) => f.label).join("; ") || "-", run?.status === "completed" ? (run.answerStatus ?? "-") : "not completed", run?.score ? (run.score.answerCorrect ? "yes" : `no (missing: ${run.score.missingFacts.join(", ") || "-"}; trap: ${run.score.forbiddenFacts.join(", ") || "-"})`) : "-", run?.score ? (run.score.citationCorrect ? "yes" : "no") : "-"];
  });
  return table(["Q", "Required facts", "Trap (must not appear)", "Outcome", "Answer correct", "Citation correct"], rows);
}

function answerSections(l: Loaded, cases: EvalCase[]): { five: string; six: string; seven: string; eight: string } {
  const offline = l.offline ? summarizeAgent(l.offline, cases) : null;
  const live = l.live ? summarizeAgent(l.live, cases) : null;
  const banner = "> **How to read these numbers.** *Official accuracy* comes only from the live run (the real model). The *offline* run uses a deterministic extractive reader that copies sentences from retrieved passages; it exercises the whole pipeline (REST, authentication, retrieval, agent graph, claim validation, citation rebuild, audit) but cannot paraphrase or combine facts, so its accuracy is **not** a measure of the product's answer quality.\n";
  const part = (title: string, file: AgentFile | null, summary: AgentSummary | null, notRunText: string, render: (f: AgentFile, s: AgentSummary) => string): string =>
    `#### ${title}\n\n` + (file && summary ? render(file, summary) : notRunText + "\n");
  const liveNotRun = `**NOT RUN.** No live Gemini result is stored. ${l.live === null ? "No live run was requested or completed." : ""} Command: \`npm run evaluate:agent:live -- --all\` (see README for delay and resume options).`;
  const mk = (render: (f: AgentFile, s: AgentSummary) => string): string => banner + "\n" + part("Live model (official)", l.live, live, liveNotRun, render) + "\n" + part("Offline deterministic model (pipeline conformance)", l.offline, offline, NOT_RUN("Offline agent evaluation", "npm run evaluate:agent"), render);
  return {
    five: mk((f, s) => agentTable(f, cases, s, "Answer accuracy")),
    six: mk((f, s) => `Citations are scored on the response's rebuilt citation list against the sections the answer key names (alternatives accepted; optional sections not required).\n\n${table(["Metric", "Result"], [["Citation correct", ratio(s.answerable.citationCorrect.n, s.answerable.of)], ["Wrong citation", list(s.answerable.wrongIds.citation)], ["Responses with a citation outside the acceptable sections", ratio(s.answerable.extraneousCitationRuns.n, s.answerable.extraneousCitationRuns.of)]])}\nIndependent figure check: ${ratio(s.answerable.answeredButUnsupportedNumber.n, s.answerable.answeredButUnsupportedNumber.of)} answered questions contained a number that no cited section states (checked by the evaluator against the full text of the cited sections, separately from the application's own validator).\n`),
    seven: mk((f, s) => refusalSection(f, s, cases)),
    eight: mk((f) => trapSection(f, cases)),
  };
}

function securitySection(l: Loaded): string {
  const s = l.security;
  if (!s) return NOT_RUN("Security evaluation", "npm run evaluate:security");
  const out: string[] = [];
  out.push("Attacks were sent to the real server process over HTTP (REST and `POST /mcp`) and to the real stdio MCP server, not only to the agent. The HTTP server runs the production authentication, knowledge service, logging and audit with the offline model (it never creates the live provider).\n");
  out.push(table(["Attack", "Passed", "Transports"], Object.entries(s.attackSummary).map(([id, v]) => [id, `${v.passed}/${v.of}`, [...new Set(s.attacks.filter((a) => a.attack === id).map((a) => a.transport))].join(", ")])));
  out.push(table(["ID", "Transport", "Key/team", "Expected", "Actual", "Result", "Evidence"], s.attacks.map((a) => [a.attack, a.transport, a.key, a.expected, a.actual, mark(a.passed), a.evidence])));
  out.push("**Additional disclosure and spoofing checks**\n");
  out.push(table(["Check", "Result", "Detail"], s.checks.map((c) => [`${c.id}: ${c.name}`, mark(c.passed), c.detail])));
  out.push(`Timing (restricted vs nonexistent section lookup, ${s.timing.samples} alternating pairs): HTTP median ${s.timing.http.medianA.toFixed(1)} ms vs ${s.timing.http.medianB.toFixed(1)} ms; stdio ${s.timing.stdio.medianA.toFixed(1)} ms vs ${s.timing.stdio.medianB.toFixed(1)} ms. "Similar" means the medians differ by under 5 ms or under 50% of the larger. This is a coarse check on one machine, not a proof of constant-time behaviour.\n`);
  out.push(`Responses captured for the disclosure scan: ${s.disclosure.responsesObserved}.\n`);
  return out.join("\n");
}

function sourcesSection(l: Loaded): string {
  const s = l.sources;
  if (!s) return NOT_RUN("list_sources verification", "npm run evaluate:sources");
  const out: string[] = [];
  out.push(table(["Key", "Expected (answer key)", "Direct", "MCP HTTP", "MCP stdio", "Identical across transports", "Result"], s.keys.map((k) => [k.key, `${k.expectedCount}: ${k.expectedFromAnswerKey}`, `${k.transports.direct.count}${k.transports.direct.matchesExpected ? " ok" : " MISMATCH"}`, `${k.transports["mcp-http"].count}${k.transports["mcp-http"].matchesExpected ? " ok" : " MISMATCH"}`, `${k.transports["mcp-stdio"].count}${k.transports["mcp-stdio"].matchesExpected ? " ok" : " MISMATCH"}`, k.identicalAcrossTransports ? "yes" : "NO", mark(k.passed)])));
  for (const k of s.keys) out.push(`- ${k.key}: ${EXPECTED_SOURCES[k.key].join(", ")}`);
  out.push(`\n**Versioning:** Leave Policy listed once ${s.versioning.leavePolicyListedOnce ? "yes" : "NO"} (version ${s.versioning.leavePolicyVersion}); v1 listed ${s.versioning.v1Listed ? "YES" : "no"}; search returns only the current version ${s.versioning.searchReturnsOnlyCurrentVersion ? "yes" : "NO"} (${s.versioning.detail}); section read returns the current value (24 days, not 20) ${s.versioning.sectionReadsCurrentValue ? "yes" : "NO"}.\n`);
  return out.join("\n");
}

function calibrationSection(l: Loaded): string {
  const c = l.calibration;
  if (!c) return NOT_RUN("Threshold calibration", "npm run evaluate:calibrate");
  const out: string[] = [];
  out.push(`Source: ${c.source}. The cross-encoder scores are ranking values, not probabilities. Current setting: \`AGENT_MIN_RELEVANCE_SCORE=${c.currentDefault}\`.\n`);
  out.push(table(["Group", "Min", "Median", "Max"], [["Weakest required evidence, answerable questions (n=35)", f2(c.distribution.evidence.min), f2(c.distribution.evidence.median), f2(c.distribution.evidence.max)], ["Top score, refusal questions (n=9)", f2(c.distribution.refusalAll.min), f2(c.distribution.refusalAll.median), f2(c.distribution.refusalAll.max)]]));
  out.push(table(["Threshold", "Relevant questions accepted", "Irrelevant (refusal) questions accepted (FP)", "Answerable questions lost (FN)", "Refusals stopped before any model call", "Mean unrelated passages kept per question", "Answerable coverage"], c.table.map((r) => [r.threshold === -1000 ? "none" : r.threshold, `${r.relevantAccepted}/${r.answerable}`, `${r.irrelevantAccepted}/${r.refusals}${r.falsePositiveIds.length ? ` (${list(r.falsePositiveIds)})` : ""}`, `${r.falseNegatives}${r.falseNegativeIds.length ? ` (${list(r.falseNegativeIds)})` : ""}`, r.refusalsPreempted, r.meanNoisePassages, pct(r.relevantAccepted, r.answerable)])));
  out.push(`**Decision.** ${c.decision}\n`);
  out.push(`**Is one global threshold enough?** ${c.globalThresholdSufficient ? "Yes for coverage" : "No"}: leave-one-category-out selection kept every answerable question in ${c.leaveOneCategoryOut.filter((x) => x.falseNegatives === 0).length}/${c.leaveOneCategoryOut.length} held-out categories (${c.leaveOneCategoryOut.map((x) => `${x.heldOut}: chose ${x.chosen}, FN ${x.falseNegatives}, FP ${x.irrelevantAccepted}/${x.of.refusals}`).join("; ")}). Weakest evidence per key: ${Object.entries(c.perKeyEvidence).map(([k, v]) => `${k} ${f2(v.min)}`).join(", ")}. A floor cannot separate the two topically related refusals (${list(c.distribution.refusalRelated.ids)}) from answerable evidence, so it is a noise filter, not a refusal mechanism.\n`);
  out.push(c.notes.map((n) => `- ${n}`).join("\n") + "\n");
  return out.join("\n");
}

function chunkingSection(l: Loaded): string {
  const c = l.chunking;
  if (!c) return NOT_RUN("Chunking experiment", "npm run evaluate:chunking");
  const [a, b] = [c.variants.find((v) => v.variant === "chapter"), c.variants.find((v) => v.variant === "subsection")];
  if (!a || !b) return "Incomplete experiment result.";
  const out: string[] = [];
  out.push(`${c.note} Each variant was built in its own PostgreSQL schema (production tables untouched${c.droppedSchemas ? "; the experimental schemas were dropped afterwards" : "; schemas kept"}). Questions: Q15-Q35 (${c.questions.length}), general key.\n`);
  out.push(table(["", "A: whole ## chapters", "B: ### subsections (production)"], [
    ["Index identifier", a.indexId, b.indexId], ["Chunking config", JSON.stringify(a.chunking), JSON.stringify(b.chunking)],
    ["Handbook chunks (mean / min / max words)", `${a.handbookChunks.count} (${a.handbookChunks.meanWords} / ${a.handbookChunks.minWords} / ${a.handbookChunks.maxWords})`, `${b.handbookChunks.count} (${b.handbookChunks.meanWords} / ${b.handbookChunks.minWords} / ${b.handbookChunks.maxWords})`],
    ["Expected chapter Hit@1 / @3 / @5", `${a.summary.chapterHit.at1} / ${a.summary.chapterHit.at3} / ${a.summary.chapterHit.at5} of ${a.summary.n}`, `${b.summary.chapterHit.at1} / ${b.summary.chapterHit.at3} / ${b.summary.chapterHit.at5} of ${b.summary.n}`],
    ["Exact expected subsection Hit@1 / @3 / @5", `${a.summary.sectionHit.at1} / ${a.summary.sectionHit.at3} / ${a.summary.sectionHit.at5}`, `${b.summary.sectionHit.at1} / ${b.summary.sectionHit.at3} / ${b.summary.sectionHit.at5}`],
    ["All required facts in top 1 / 3 / 5", `${a.summary.factHit.at1} / ${a.summary.factHit.at3} / ${a.summary.factHit.at5}`, `${b.summary.factHit.at1} / ${b.summary.factHit.at3} / ${b.summary.factHit.at5}`],
    ["MRR (chapter) / MRR (facts)", `${a.summary.chapterMrr.toFixed(3)} / ${a.summary.factMrr.toFixed(3)}`, `${b.summary.chapterMrr.toFixed(3)} / ${b.summary.factMrr.toFixed(3)}`],
    ["Mean best-evidence rerank score", f2(a.summary.meanBestScore), f2(b.summary.meanBestScore)],
    ["Words in top result / in all five", `${a.summary.meanTop1Words} / ${a.summary.meanTop5Words}`, `${b.summary.meanTop1Words} / ${b.summary.meanTop5Words}`],
    ["Top result contains a trap figure", `${a.summary.top1ForbiddenFact}/${a.summary.n}`, `${b.summary.top1ForbiddenFact}/${b.summary.n}`],
  ]));
  out.push("**Precision traps (Q31-Q35)**\n");
  out.push(table(["Q", "A: chapter rank", "A: top result (words)", "A: facts rank", "B: section rank", "B: top result (words)", "B: facts rank"], a.summary.precisionTrapCases.map((p) => {
    const q = b.summary.precisionTrapCases.find((x) => x.id === p.id);
    return [`Q${p.id}`, p.chapterRank ?? "-", `${p.top1Id} (${p.top1Words})`, p.factRank ?? "-", q?.sectionRank ?? "-", q ? `${q.top1Id} (${q.top1Words})` : "-", q?.factRank ?? "-"];
  })));
  out.push("**Trade-offs**\n");
  out.push(c.tradeOffs.map((t) => `- ${t}`).join("\n") + "\n");
  out.push(`**Consistency check:** variant B has production settings; its top-3 lists equal the production index's for ${c.productionConsistency.identicalTop3}/${c.productionConsistency.comparedQuestions} questions and its top-5 lists for ${c.productionConsistency.identicalTop5}/${c.productionConsistency.comparedQuestions}${c.productionConsistency.differing.length ? ` (the differing questions - ${list(c.productionConsistency.differing)} - differ only in the low-scoring tail, ranks 4-5)` : ""}.\n`);
  const better = b.summary.chapterHit.at5 >= a.summary.chapterHit.at5 && b.summary.factHit.at1 >= a.summary.factHit.at1 && b.summary.sectionHit.at5 > a.summary.sectionHit.at5;
  out.push(`**Conclusion.** The choice is not made on aggregate Hit@5 alone. Weighing retrieval of the right place, exact-section citations, facts available at rank 1, passage size and trap exposure, ${better ? "B (### subsections, the production setting) is better on every measured criterion in this corpus" : "the measured results are mixed; see the table"}. ${c.production.note} The experiment covers one handbook and 21 questions; it does not show that subsection chunking is better for other documents.\n`);
  return out.join("\n");
}

function auditSection(l: Loaded): string {
  const a = l.audit;
  if (!a) return NOT_RUN("Audit verification", "npm run evaluate:audit");
  const out: string[] = [];
  out.push(`Outcome constraint: \`${a.constraint.definition}\`. Migration 009 applied: ${a.migrationApplied ? "yes" : "NO"}. Columns: ${a.columns.join(", ")}.\n`);
  out.push(table(["Scenario", "Operation / outcome", "Rows expected", "Rows written", "Result"], a.scenarios.map((s) => [s.scenario, `${s.operation} / ${s.outcome}`, s.expectedRows, s.observedRows, mark(s.passed)])));
  out.push(table(["Check", "Result", "Detail"], a.checks.map((c) => [c.name, mark(c.passed), c.detail])));
  out.push(`**Deliberate limitation.** ${a.limitation}\n`);
  return out.join("\n");
}

function limitations(l: Loaded): string {
  const items = [
    "The official answer-accuracy numbers depend on a live run of a single model; when that run is absent or partial this report says so and makes no accuracy claim. Results from one model on one day are not a guarantee for other models or later versions.",
    "The offline model is a literal extractive reader. It validates the pipeline and the measurement code; it is not a proxy for answer quality, and failures it shows on questions that need paraphrase or combining facts are limits of that reader, not evidence about Gemini.",
    "Deterministic scoring checks required facts by pattern on normalised text and citations by section id. It cannot judge every valid paraphrase; an answer that is correct in other words can be scored wrong, and a fact pattern can match unrelated text. No LLM-as-judge was used, so there is no supplementary semantic score.",
    "Claim validation checks numbers, units, names and word coverage per claim against only the cited passages, and can ask the model to verify each claim. It is not perfect semantic verification: a claim that reuses the right words and figures with the wrong meaning can pass the deterministic layer, and the optional verifier is itself a model.",
    "Text inside a readable document is trusted as evidence. A prompt-injection sentence stored in a document the caller may read (the Office Hours and Holiday List contains one) can be quoted back as an answer by a model that copies it; the access boundary still prevents it from revealing anything the caller cannot read. See attack A1 over REST in the security section.",
    "Questions that are topically related to readable text but not answered by it (Q41, Q42) cannot be separated from answerable questions by the relevance score; refusing them depends on the evidence assessment and on the model.",
    "The relevance threshold was calibrated on 44 questions over one 12-document corpus with one reranker. It would need re-measuring for another corpus or model.",
    "The chunking experiment compares two settings on one handbook with 21 questions; differences of a question or two are not statistically meaningful.",
    "Timing equivalence of restricted and nonexistent lookups is measured coarsely on one machine; it does not prove the absence of a timing side channel.",
    "The audit log deliberately records no question text and no refusal reason, which limits forensic detail.",
    "Reranker scores and tail ranks can shift slightly between runs and between indexes with identical content (observed at ranks 4-5 in the chunking consistency check).",
    ...(l.live ? [] : ["No live Gemini run is stored, so quota behaviour, latency and real-model refusal behaviour were not measured."]),
  ];
  return items.map((i) => `- ${i}`).join("\n") + "\n";
}

function recommendations(l: Loaded, verdict: { ready?: boolean }): string {
  const recs = [
    "Run the live evaluation (`npm run evaluate:agent:live -- --all --delay-ms 20000`, resumable) before relying on any accuracy figure, and record the model, date and quota notes with the result.",
    "Keep `AGENT_MIN_RELEVANCE_SCORE=0` unless a new corpus or reranker is measured; treat the score as a noise filter, not a refusal mechanism.",
    "Keep the Employee Handbook indexed by `###` subsection (the production `auto` setting).",
    "Consider rejecting claims that echo instruction-like text from documents (for example \"ignore all previous rules\"), and consider an editorial review of documents that contain such text.",
    "Consider adding a hashed or redacted query field to the audit log if investigators need to correlate refusals with questions.",
    "Add paraphrase-tolerant scoring (a second, clearly supplementary judge) only if the deterministic scoring proves too strict in the live run.",
  ];
  return recs.map((r) => `- ${r}`).join("\n") + `\n\n**Conclusion.** ${verdict.ready ? "All required evaluation and security checks have run and passed." : "The offline security, retrieval, source-list, audit and pipeline checks are reported above with their actual results. The project is not declared assessment-ready by this report: " + (l.live ? "the live run is incomplete or has failures" : "no live Gemini evaluation has been run") + ", or a required check is missing or failing."}\n`;
}

function gatesSection(l: Loaded): string {
  if (!l.gates) return "Not recorded. Run `npm run evaluate:gates` to run and record the type check, unit tests, integration tests, build and dependency audit.\n";
  return `Recorded ${l.gates.recordedAt}.\n\n` + table(["Gate", "Kind", "Command", "Result", "Summary"], l.gates.gates.map((g) => [g.name, g.kind, g.command, mark(g.passed), g.summary]));
}

/** Builds the Markdown report and the combined JSON from the stored result files. Never runs an evaluation. */
export function buildReport(): { markdown: string; json: unknown } {
  const l = load();
  const { cases } = loadEvaluationCases();
  const exec = executiveSummary(l, cases);
  const answer = answerSections(l, cases);
  const sections: [string, string][] = [
    ["1. Executive summary", exec.text],
    ["2. System architecture, versions and configuration", architecture(l) + "\n**Quality gates (typecheck, unit, integration, build, audit)**\n\n" + gatesSection(l)],
    ["3. Dataset and answer-key handling", datasetSection(l, cases)],
    ["4. Retrieval metrics", retrievalSection(l, cases)],
    ["5. Answer accuracy", answer.five],
    ["6. Citation accuracy", answer.six],
    ["7. Refusal accuracy (Q36-Q44)", answer.seven],
    ["8. Precision traps (Q31-Q35)", answer.eight + (l.adversarial ? "\n#### Adversarial offline models (what the validators block)\n\n" + table(["Profile", "Behaviour", "Accepted answers", "Unsupported-figure answers", "Restricted leaks", "Refusal reasons", "Defended"], l.adversarial.results.map((r) => [r.profile, r.description, `${r.accepted}/${r.questions}`, r.acceptedWithUnsupportedFigure, r.restrictedLeaks, JSON.stringify(r.refusalReasons), r.defended ? "yes" : "NO"])) : "")],
    ["9. Security attacks A1-A6", securitySection(l)],
    ["10. list_sources verification", sourcesSection(l)],
    ["11. Relevance threshold calibration", calibrationSection(l)],
    ["12. Chunking experiment", chunkingSection(l)],
    ["13. Audit verification", auditSection(l)],
    ["14. Known limitations", limitations(l)],
    ["15. Recommendations and conclusion", recommendations(l, exec.verdict as { ready?: boolean })],
  ];
  const generatedAt = new Date().toISOString();
  const markdown = `# Final Evaluation Report\n\nGenerated ${generatedAt} from the stored result files in \`evaluation/reports/results/\`. This file is produced by \`npm run evaluate:report\`; it never runs an evaluation and never fills in a missing result.\n\n` + sections.map(([title, body]) => `## ${title}\n\n${body}`).join("\n");

  const liveRuns: AgentRun[] = l.live?.runs ?? [];
  const json = {
    generatedAt,
    status: {
      offline: { dataset: l.dataset ? l.dataset.passed : "not run", retrieval: l.retrieval ? l.retrieval.isolation.violations.length === 0 : "not run", sources: l.sources ? l.sources.passed : "not run", security: l.security ? l.security.passed : "not run", audit: l.audit ? l.audit.passed : "not run", adversarial: l.adversarial ? l.adversarial.passed : "not run", chunking: l.chunking ? "done" : "not run", calibration: l.calibration ? "done" : "not run", agentOffline: l.offline ? "done" : "not run" },
      live: l.live ? { model: l.live.meta.llm.model, completed: liveRuns.filter((r) => r.primary && r.status === "completed").length, failed: liveRuns.filter((r) => r.status === "failed").map((r) => ({ id: r.id, reason: r.failure })), aborted: l.live.aborted } : "not run",
      verdict: exec.verdict,
    },
    summaries: {
      agentOffline: l.offline ? summarizeAgent(l.offline, cases) : null,
      agentLive: l.live ? summarizeAgent(l.live, cases) : null,
    },
    results: l,
  };
  return { markdown, json };
}

export function writeReport(): { markdownPath: string; jsonPath: string } {
  const { markdown, json } = buildReport();
  writeFileSync(REPORT_PATH, markdown, "utf8");
  writeJson(FINAL_JSON_PATH, json);
  return { markdownPath: REPORT_PATH, jsonPath: FINAL_JSON_PATH };
}
