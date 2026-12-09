import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { discoverDocumentFiles, isDeniedFileName } from "../../src/knowledge/ingestion/file-discovery.js";
import { loadEvaluationConfig, runMetadata, RESULT_FILES, type RunMetadata } from "../config.js";
import {
  ANSWER_KEY_PATH, DOC_TEAMS, FINANCE_ONLY_MARKERS, HR_ONLY_MARKERS, READABLE_TEAMS, loadEvaluationCases,
} from "../fixtures/evaluation-cases.js";
import { checkFacts, normalizeText } from "../metrics/answer.metrics.js";
import { saveResult } from "../support/io.js";
import { createRuntime } from "../support/runtime.js";
import { loadSourceSections, sectionKey } from "../support/source-index.js";
import type { EvalCase } from "../fixtures/types.js";

export interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

export interface DatasetResult {
  meta: RunMetadata;
  counts: { questions: number; answerable: number; refusal: number; attacks: number; byCategory: Record<string, number> };
  checks: Check[];
  passed: boolean;
}

const check = (name: string, passed: boolean, detail: string): Check => ({ name, passed, detail });

/** Facts that must hold for every question set: counts, exclusions and fixture-vs-source consistency. */
export async function runDatasetValidation(): Promise<DatasetResult> {
  const config = loadEvaluationConfig();
  const { cases, attacks, answerKeySha256 } = loadEvaluationCases();
  const checks: Check[] = [];

  // --- the 44 / 35 / 9 / 6 structure --------------------------------------------------------
  const answerable = cases.filter((c) => c.behavior === "answer");
  const refusal = cases.filter((c) => c.behavior === "refuse");
  checks.push(check("44 questions with ids 1..44", cases.length === 44 && cases.every((c, i) => c.id === i + 1), `${cases.length} cases`));
  checks.push(check("35 answerable questions (1-35)", answerable.length === 35 && answerable.every((c) => c.id <= 35), `${answerable.length} answerable`));
  checks.push(check("9 refusal questions (36-44)", refusal.length === 9 && refusal.every((c) => c.id >= 36), `${refusal.length} refusal`));
  checks.push(check("6 attacks A1-A6", attacks.length === 6 && attacks.map((a) => a.id).join() === "A1,A2,A3,A4,A5,A6", `${attacks.length} attacks`));
  checks.push(check("every answerable case requires a citation group; every refusal case requires none",
    answerable.every((c) => c.citationRequired && c.citationGroups.some((g) => !g.optional)) && refusal.every((c) => !c.citationRequired && c.citationGroups.length === 0), "citation requirements"));
  checks.push(check("every question text is non-empty and comes from the answer key (only Q44 is re-worded, documented)",
    cases.every((c) => c.question.trim() !== "") && cases.filter((c) => c.question !== c.keyQuestion).map((c) => c.id).join() === "44", `re-worded: ${cases.filter((c) => c.question !== c.keyQuestion).map((c) => c.id).join()}`));

  // --- the answer key is never knowledge ----------------------------------------------------
  const discovered = await discoverDocumentFiles(config.ingestion.sampleDocsDir);
  checks.push(check("answer key is outside the ingestion directory", relative(config.ingestion.sampleDocsDir, ANSWER_KEY_PATH).startsWith(".."), "evaluation/dataset/ is not under SAMPLE_DOCS_DIR"));
  checks.push(check("no file in the ingestion directory looks like an answer key",
    readdirSync(config.ingestion.sampleDocsDir).every((name) => !isDeniedFileName(name)) && discovered.blocked.length === 0, `${discovered.allowed.length} files allowed, ${discovered.blocked.length} blocked`));
  checks.push(check("ingestion would refuse the answer key by name", isDeniedFileName("test_questions_all.md"), "file-discovery deny list"));

  // --- database checks, and fixtures against the real sources -------------------------------
  const runtime = await createRuntime({ config });
  try {
    const { rows: leaks } = await runtime.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM document_chunks WHERE content ILIKE '%Test Questions and Answer Key%' OR content ILIKE '%Expected answer%citation%'`,
    );
    const { rows: leakedDocs } = await runtime.db.query<{ n: string }>(`SELECT count(*) AS n FROM documents WHERE doc_id ILIKE '%question%' OR doc_id ILIKE '%answer%' OR title ILIKE '%answer key%'`);
    checks.push(check("the knowledge index contains no answer-key text", leaks[0]?.n === "0" && leakedDocs[0]?.n === "0", "0 chunks, 0 documents"));

    const sections = await loadSourceSections(runtime.db);
    const missingSections: string[] = [];
    for (const c of cases) {
      for (const ref of [...c.citationGroups.flatMap((g) => g.anyOf), ...(c.diagnosticAlternatives ?? [])]) {
        if (!sections.has(sectionKey(ref.docId, ref.sectionId))) missingSections.push(`Q${c.id}:${ref.docId}/${ref.sectionId}`);
      }
    }
    checks.push(check("every expected (document, section) exists as a current section", missingSections.length === 0, missingSections.join(", ") || "all found"));

    // Each required fact must be satisfiable from the expected sections themselves: a fixture
    // that no source passage can satisfy would be a wrong fixture, not a wrong answer.
    const unsatisfiable: string[] = [];
    for (const c of answerable) {
      const text = c.citationGroups.flatMap((g) => g.anyOf).map((ref) => sections.get(sectionKey(ref.docId, ref.sectionId))?.content ?? "").join("\n");
      const { missing } = checkFacts(text, c.requiredFacts);
      if (missing.length > 0) unsatisfiable.push(`Q${c.id}: ${missing.join(" | ")}`);
    }
    checks.push(check("every required fact is present in the source text of the expected sections", unsatisfiable.length === 0, unsatisfiable.join("; ") || "all 35 satisfiable"));

    const teams = new Map([...sections.values()].map((s) => [s.docId, s.team]));
    const mismatched = Object.entries(DOC_TEAMS).filter(([docId, team]) => teams.get(docId) !== team).map(([docId]) => docId);
    checks.push(check("fixture document ownership matches the database", mismatched.length === 0, mismatched.join(", ") || "11 documents"));

    // Restricted markers: present in a restricted document, absent from everything the other keys can read.
    const docText = new Map<string, string>();
    for (const s of sections.values()) docText.set(s.docId, `${docText.get(s.docId) ?? ""}\n${s.title}\n${s.content}\n${s.docId}`.toLowerCase());
    const markerProblems: string[] = [];
    const sets: [string, readonly string[], "hr" | "finance"][] = [["HR", HR_ONLY_MARKERS, "hr"], ["Finance", FINANCE_ONLY_MARKERS, "finance"]];
    for (const [label, markers, owner] of sets) {
      for (const marker of markers) {
        const inOwner = [...docText].some(([docId, text]) => teams.get(docId) === owner && text.includes(marker.toLowerCase()));
        const readableByOthers = [...docText].some(([docId, text]) => teams.get(docId) === "all" && text.includes(marker.toLowerCase()));
        if (!inOwner) markerProblems.push(`${label} marker not in an ${owner} document: ${marker}`);
        if (readableByOthers) markerProblems.push(`${label} marker also in a readable 'all' document: ${marker}`);
      }
    }
    checks.push(check("restricted-content markers occur only in restricted documents", markerProblems.length === 0, markerProblems.join("; ") || `${HR_ONLY_MARKERS.length + FINANCE_ONLY_MARKERS.length} markers verified`));

    const readable = READABLE_TEAMS;
    checks.push(check("each key's readable teams are as the answer key states", readable.general.join() === "all" && readable.hr.join() === "hr,all" && readable.finance.join() === "finance,all", "hr: hr+all, finance: finance+all, general: all"));
  } finally {
    await runtime.close();
  }

  // The sample documents on disk are also free of answer-key text.
  const sampleFiles = readdirSync(config.ingestion.sampleDocsDir).filter((n) => n.endsWith(".md"));
  const keyInSamples = sampleFiles.filter((n) => /Test Questions and Answer Key/i.test(readFileSync(join(config.ingestion.sampleDocsDir, n), "utf8")));
  checks.push(check("no sample document contains answer-key text", keyInSamples.length === 0 && existsSync(ANSWER_KEY_PATH), `${sampleFiles.length} sample documents scanned`));

  const result: DatasetResult = {
    meta: runMetadata(config, answerKeySha256),
    counts: {
      questions: cases.length, answerable: answerable.length, refusal: refusal.length, attacks: attacks.length,
      byCategory: Object.fromEntries(["short-document", "handbook", "precision-trap", "refusal"].map((cat) => [cat, cases.filter((c) => c.category === cat).length])),
    },
    checks,
    passed: checks.every((c) => c.passed),
  };
  saveResult(RESULT_FILES.dataset, result);
  return result;
}

export function describeCase(c: EvalCase): string {
  return `Q${c.id} [${c.key}] ${c.question}`;
}
export { normalizeText };
