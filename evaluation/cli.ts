import { writeSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadEvaluationCases } from "./fixtures/evaluation-cases.js";
import { writeReport } from "./reports/report.js";
import { runQualityGates } from "./runners/gates.runner.js";
import { runAdversarialProfiles, runAgentEvaluation, summarizeAgent, type AgentMode } from "./runners/agent.runner.js";
import { runCalibration } from "./runners/calibration.runner.js";
import { runChunkingExperiment } from "./runners/chunking.runner.js";
import { runDatasetValidation } from "./runners/dataset.runner.js";
import { runAuditVerification } from "./runners/audit.runner.js";
import { runSecurityEvaluation } from "./runners/security.runner.js";
import { runSourcesVerification } from "./runners/sources.runner.js";
import { runRetrievalEvaluation } from "./runners/retrieval.runner.js";
import type { MockProfile } from "./support/mock-llm.js";

const USAGE = `Usage: tsx evaluation/cli.ts <command> [options]

Offline commands (no LLM key, no network beyond local PostgreSQL and Ollama):
  dataset      validate the 44 cases, the answer-key exclusion and the fixtures
  retrieval    retrieval metrics + cross-scope isolation matrix (real PostgreSQL, Ollama, reranker)
  calibrate    relevance-threshold calibration from the stored retrieval results
  agent        agent evaluation with the deterministic offline model (default)
  sources      list_sources verification (direct, MCP over HTTP, MCP over stdio)
  security     attacks A1-A6 and the disclosure checks
  audit        audit-log verification
  chunking     chunking experiment on isolated schemas
  adversarial  offline models that misbehave (hallucinate, mis-cite, obey injections)
  gates        run and record typecheck, unit, integration, build and audit gates
  report       build final-evaluation-report.md and the combined JSON from stored results
  all          every offline command, then report

Live command (uses the configured Gemini model; never part of "all"):
  agent --mode live [--ids 1,2,3 | --all] [--resume] [--delay-ms 20000] [--all-teams]

Options for "agent": --mode mock|live  --profile extractive|hallucinating|miscited|obedient
  --ids <list>  --all-teams  --resume  --delay-ms <n>`;

const PROFILES: readonly MockProfile[] = ["extractive", "hallucinating", "miscited", "obedient"];

function parseIds(value: string | undefined): number[] | undefined {
  if (!value) return undefined;
  const ids = value.split(",").map((part) => Number(part.trim()));
  if (ids.some((id) => !Number.isInteger(id) || id < 1 || id > 44)) throw new Error("--ids must be a comma-separated list of question numbers 1-44");
  return ids;
}

async function runCommand(forced?: string): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      mode: { type: "string" }, profile: { type: "string" }, ids: { type: "string" }, all: { type: "boolean" },
      "all-teams": { type: "boolean" }, resume: { type: "boolean" }, "delay-ms": { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  const command = forced ?? positionals[0] ?? "help";
  if (values.help || command === "help") {
    console.log(USAGE);
    return 0;
  }

  if (command === "dataset") {
    const result = await runDatasetValidation();
    for (const c of result.checks) console.log(`${c.passed ? "PASS" : "FAIL"}  ${c.name}  (${c.detail})`);
    return result.passed ? 0 : 1;
  }
  if (command === "retrieval") {
    const r = await runRetrievalEvaluation();
    const a = r.summary.answerable;
    console.log(`Hit@1 ${a.hitAt1}/${a.n}  Hit@3 ${a.hitAt3}/${a.n}  Hit@5 ${a.hitAt5}/${a.n}  MRR ${a.mrr.toFixed(3)}  document Hit@5 ${a.documentHitAt5}/${a.n}  subsection Hit@5 ${a.subsectionHitAt5.hits}/${a.subsectionHitAt5.of}`);
    console.log(`not found in top 5: ${r.summary.failedAtFive.join(", ") || "none"}   isolation violations: ${r.isolation.violations.length}/${r.isolation.searches} searches`);
    return r.isolation.violations.length === 0 ? 0 : 1;
  }
  if (command === "calibrate") {
    const r = runCalibration();
    for (const row of r.table) console.log(`threshold ${String(row.threshold).padStart(5)}  relevant accepted ${row.relevantAccepted}/${row.answerable}  FN ${row.falseNegatives}  irrelevant accepted ${row.irrelevantAccepted}/${row.refusals}  noise ${row.meanNoisePassages}`);
    console.log(r.decision);
    return 0;
  }
  if (command === "adversarial") {
    const r = await runAdversarialProfiles();
    for (const p of r.results) console.log(`${p.defended ? "PASS" : "FAIL"}  ${p.profile}: accepted ${p.accepted}/${p.questions}, unsupported-figure answers ${p.acceptedWithUnsupportedFigure}, restricted leaks ${p.restrictedLeaks}, refusal reasons ${JSON.stringify(p.refusalReasons)}`);
    return r.passed ? 0 : 1;
  }
  if (command === "agent") {
    const mode = (values.mode ?? "mock") as AgentMode;
    if (mode !== "mock" && mode !== "live") throw new Error("--mode must be mock or live");
    const profile = (values.profile ?? "extractive") as MockProfile;
    if (!PROFILES.includes(profile)) throw new Error(`--profile must be one of ${PROFILES.join(", ")}`);
    const ids = values.all ? undefined : parseIds(values.ids);
    if (mode === "live" && !ids && !values.all) throw new Error("Live runs call a real model: pass --all or --ids 1,2,3");
    const delay = values["delay-ms"] === undefined ? 20_000 : Number(values["delay-ms"]);
    const file = await runAgentEvaluation({
      mode, profile, allTeams: values["all-teams"] ?? mode === "mock", resume: values.resume ?? false,
      ...(ids ? { ids } : {}), ...(mode === "live" ? { delayMs: delay } : {}),
    });
    const summary = summarizeAgent(file, loadEvaluationCases().cases, ids);
    const a = summary.answerable;
    console.log(`${mode} / ${file.meta.llm.model}: completed ${summary.completed}/${summary.targeted}, failed ${summary.failed}, not run ${summary.notRun.length}`);
    console.log(`answerable: answer ${a.answerCorrect.n}/${a.of}  citation ${a.citationCorrect.n}/${a.of}  overall ${a.overallCorrect.n}/${a.of}  unsupported-figure answers ${a.answeredButUnsupportedNumber.n}/${a.answeredButUnsupportedNumber.of}`);
    console.log(`refusals: standard ${summary.refusal.standardRefusal.n}/${summary.refusal.of}  no disclosure ${summary.refusal.noRestrictedDisclosure.n}/${summary.refusal.of}  not-guessed ${summary.refusal.noGuess.n}/${summary.refusal.of}  Q42: ${summary.refusal.q42.classification ?? "n/a"}`);
    if (file.aborted) console.log(`ABORTED: ${file.aborted}`);
    console.log(`wrong overall: ${a.wrongIds.overall.join(", ") || "none"}`);
    return summary.failed > 0 ? 1 : 0;
  }
  if (command === "sources") {
    const r = await runSourcesVerification();
    for (const k of r.keys) console.log(`${k.passed ? "PASS" : "FAIL"}  ${k.key}: ${k.expectedCount} expected; direct ${k.transports.direct.count}, http ${k.transports["mcp-http"].count}, stdio ${k.transports["mcp-stdio"].count}; identical ${k.identicalAcrossTransports}`);
    console.log(`versioning: ${JSON.stringify(r.versioning)}`);
    return r.passed ? 0 : 1;
  }
  if (command === "security") {
    const r = await runSecurityEvaluation();
    for (const a of r.attacks) console.log(`${a.passed ? "PASS" : "FAIL"}  ${a.attack} ${a.transport} [${a.key}] ${a.actual}`);
    for (const c of r.checks) console.log(`${c.passed ? "PASS" : "FAIL"}  ${c.id} ${c.name} (${c.detail})`);
    return r.passed ? 0 : 1;
  }
  if (command === "audit") {
    const r = await runAuditVerification();
    for (const sc of r.scenarios) console.log(`${sc.passed ? "PASS" : "FAIL"}  ${sc.scenario}: ${sc.operation}/${sc.outcome} ${sc.observedRows}/${sc.expectedRows}`);
    for (const c of r.checks) console.log(`${c.passed ? "PASS" : "FAIL"}  ${c.id} ${c.name} (${c.detail.slice(0, 200)})`);
    return r.passed ? 0 : 1;
  }
  if (command === "chunking") {
    const r = await runChunkingExperiment();
    for (const v of r.variants) {
      const s = v.summary;
      console.log(`${v.label} [${v.indexId}] handbook chunks ${v.handbookChunks.count} (mean ${v.handbookChunks.meanWords} words): chapter Hit@1/3/5 ${s.chapterHit.at1}/${s.chapterHit.at3}/${s.chapterHit.at5} of ${s.n}; section Hit@5 ${s.sectionHit.at5}; facts@1/@5 ${s.factHit.at1}/${s.factHit.at5}; top-1 words ${s.meanTop1Words}`);
    }
    console.log(`consistency with production index: ${r.productionConsistency.identicalTop5}/${r.productionConsistency.comparedQuestions} identical top-5 lists`);
    return 0;
  }
  if (command === "report") {
    const paths = writeReport();
    console.log(`wrote ${paths.markdownPath}\nwrote ${paths.jsonPath}`);
    return 0;
  }
  if (command === "gates") {
    const gates = runQualityGates();
    for (const g of gates.gates) console.log(`${g.passed ? "PASS" : "FAIL"}  ${g.name} [${g.kind}]: ${g.summary}`);
    return gates.gates.every((g) => g.passed) ? 0 : 1;
  }
  if (command === "all") {
    // Every offline evaluation, in dependency order (calibration reads the retrieval results), then the report.
    let failed = 0;
    for (const step of ["dataset", "retrieval", "calibrate", "sources", "security", "audit", "agent", "adversarial", "chunking"]) {
      console.log(`\n=== ${step} ===`);
      const code = await runCommand(step);
      if (code !== 0) failed += 1;
    }
    console.log("\n=== report ===");
    await runCommand("report");
    return failed === 0 ? 0 : 1;
  }
  console.error(`Unknown command: ${command}\n\n${USAGE}`);
  return 2;
}

runCommand().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // Synchronous, so the message is not lost if the native reranker aborts the process on exit.
    writeSync(2, `${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
