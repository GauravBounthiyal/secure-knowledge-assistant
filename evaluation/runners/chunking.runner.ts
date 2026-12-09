import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAuthServices } from "../../src/auth/create-auth-services.js";
import { createDatabase, type Database } from "../../src/database/pool.js";
import { createChunkEmbeddingRepository } from "../../src/database/repositories/chunk-embedding.repository.js";
import { createDocumentRepository } from "../../src/database/repositories/document.repository.js";
import { EmbeddingService } from "../../src/knowledge/embeddings/embedding.service.js";
import { createEmbeddingProvider } from "../../src/knowledge/embeddings/embedding-provider.js";
import { createKnowledgeService } from "../../src/knowledge/create-knowledge-service.js";
import { IngestionService } from "../../src/knowledge/ingestion/ingestion.service.js";
import { loadEvaluationConfig, runMetadata, RESULT_FILES, type RunMetadata } from "../config.js";
import { loadEvaluationCases } from "../fixtures/evaluation-cases.js";
import type { CitationGroup, EvalCase } from "../fixtures/types.js";
import { checkFacts } from "../metrics/answer.metrics.js";
import { caseRank, hitAt, reciprocalRank, type RankedResult } from "../metrics/retrieval.metrics.js";
import { loadResult, saveResult } from "../support/io.js";
import type { RetrievalResult } from "./retrieval.runner.js";

type Variant = "chapter" | "subsection";

export interface VariantIndex {
  variant: Variant;
  label: string;
  schema: string;
  indexId: string;
  chunking: { strategy: Variant; maxChunkChars: number; chunkOverlapChars: number };
  handbookChunks: { count: number; meanWords: number; minWords: number; maxWords: number };
  totalChunks: number;
}

export interface ChunkingCase {
  id: number;
  chapterRank: number | null;
  sectionRank: number | null;
  /** Smallest k at which the top-k passages together state every required fact. */
  factRank: number | null;
  bestScore: number | null;
  top1Words: number;
  top5Words: number;
  top1Id: string;
  top1HasForbiddenFact: boolean;
  top5Ids: string[];
}

export interface VariantSummary {
  n: number;
  chapterHit: { at1: number; at3: number; at5: number };
  sectionHit: { at1: number; at3: number; at5: number };
  factHit: { at1: number; at3: number; at5: number };
  chapterMrr: number;
  factMrr: number;
  meanBestScore: number;
  meanTop1Words: number;
  meanTop5Words: number;
  top1ForbiddenFact: number;
  precisionTrapCases: { id: number; chapterRank: number | null; sectionRank: number | null; factRank: number | null; top1Id: string; top1Words: number }[];
}

export interface ChunkingResult {
  meta: RunMetadata;
  questions: number[];
  note: string;
  variants: (VariantIndex & { cases: ChunkingCase[]; summary: VariantSummary })[];
  /** Variant B uses production settings: its rankings must equal the production index's. */
  productionConsistency: { comparedQuestions: number; identicalTop5: number; identicalTop3: number; differing: number[] };
  tradeOffs: string[];
  production: { strategy: string; note: string };
  droppedSchemas: boolean;
}

const SCHEMA_PATTERN = /^ska_eval_chunk_[a-z]+_[a-z0-9]+$/;
const chapterOf = (sectionId: string): string => sectionId.split(".")[0] as string;
const words = (text: string): number => text.split(/\s+/).filter(Boolean).length;

/** The Up part of every migration, so an experimental schema has exactly the production tables. */
function migrationSql(): string[] {
  const dir = join(import.meta.dirname, "..", "..", "src", "database", "migrations");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => readFileSync(join(dir, name), "utf8").split("-- Down Migration")[0]?.replace("-- Up Migration", "") ?? "");
}

function mapToChapters(groups: CitationGroup[]): CitationGroup[] {
  return groups.map((g) => ({
    ...(g.optional ? { optional: true } : {}),
    anyOf: g.anyOf.map((ref) => ({ docId: ref.docId, sectionId: chapterOf(ref.sectionId) })),
  }));
}

/**
 * Handbook chunking experiment. Each variant is built in its OWN PostgreSQL schema (production
 * tables are never touched), ingested with the same documents and embedded with the same model,
 * then Q15-Q35 are run against it with the general key through the real retrieval service.
 */
export async function runChunkingExperiment(options: { keepSchemas?: boolean } = {}): Promise<ChunkingResult> {
  const config = loadEvaluationConfig();
  const { cases, answerKeySha256 } = loadEvaluationCases();
  const questions = cases.filter((c) => c.id >= 15 && c.id <= 35);
  const runTag = Date.now().toString(36);
  const base = config.ingestion.chunking;
  const definitions: { variant: Variant; label: string }[] = [
    { variant: "chapter", label: "A: whole ## chapters" },
    { variant: "subsection", label: "B: ### subsections" },
  ];
  const admin = createDatabase(config.databaseUrl);
  const created: string[] = [];
  const variants: ChunkingResult["variants"] = [];
  try {
    for (const { variant, label } of definitions) {
      const schema = `ska_eval_chunk_${variant}_${runTag}`;
      if (!SCHEMA_PATTERN.test(schema)) throw new Error("unsafe schema name");
      await admin.query(`CREATE SCHEMA ${schema}`);
      created.push(schema);

      const url = new URL(config.databaseUrl);
      url.searchParams.set("options", `-c search_path=${schema},public`);
      const db: Database = createDatabase(url.toString());
      try {
        for (const sql of migrationSql()) await db.query(sql);
        const chunking = {
          strategy: variant,
          maxChunkChars: base.maxChunkChars,
          chunkOverlapChars: base.chunkOverlapChars,
          autoSubsectionMinWords: base.autoSubsectionMinWords,
        };
        await new IngestionService({ db, repository: createDocumentRepository(), documentsDir: config.ingestion.sampleDocsDir, chunking }).ingestAll();
        await new EmbeddingService({
          db,
          repository: createChunkEmbeddingRepository(),
          provider: createEmbeddingProvider(config.embedding),
          batchSize: config.embedding.batchSize,
          concurrency: config.embedding.concurrency,
        }).embedPendingChunks();

        const { rows: chunkRows } = await db.query<{ doc_id: string; section_title: string; content: string }>(
          `SELECT d.doc_id, c.section_title, c.content
             FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE d.is_current ORDER BY d.doc_id, c.chunk_index`,
        );
        const handbook = chunkRows.filter((r) => r.doc_id === "all-employee-handbook").map((r) => words(r.content));
        const indexId = createHash("sha256").update(chunkRows.map((r) => `${r.doc_id}|${r.section_title}|${r.content}`).join("\n")).digest("hex").slice(0, 16);

        const auth = createAuthServices(db);
        const key = await auth.apiKeys.create("all");
        const knowledge = createKnowledgeService(config, db);
        const caseRows: ChunkingCase[] = [];
        try {
          const { scope } = await auth.authentication.authenticate(key.apiKey);
          for (const testCase of questions) {
            const { results } = await knowledge.searchKnowledge({ query: testCase.question, scope, limit: 5 });
            const ranked: RankedResult[] = results.map((r, i) => ({
              rank: i + 1, docId: r.docId, documentTitle: r.documentTitle, version: r.version, sectionId: r.sectionId, sectionTitle: r.sectionTitle, score: r.relevanceScore,
            }));
            const chapterRanked = ranked.map((r) => ({ ...r, sectionId: chapterOf(r.sectionId) }));
            const required = testCase.citationGroups.filter((g) => !g.optional);
            const chapterGroups = mapToChapters(required);
            let factRank: number | null = null;
            for (let k = 1; k <= results.length && factRank === null; k++) {
              const text = results.slice(0, k).map((r) => r.content).join("\n");
              if (checkFacts(text, testCase.requiredFacts).missing.length === 0) factRank = k;
            }
            const best = ranked.filter((r) => chapterGroups.some((g) => g.anyOf.some((ref) => ref.docId === r.docId && ref.sectionId === chapterOf(r.sectionId))));
            caseRows.push({
              id: testCase.id,
              chapterRank: caseRank(chapterRanked, chapterGroups, "section"),
              sectionRank: caseRank(ranked, required, "section"),
              factRank,
              bestScore: best.length ? Math.max(...best.map((r) => r.score)) : null,
              top1Words: results[0] ? words(results[0].content) : 0,
              top5Words: results.reduce((sum, r) => sum + words(r.content), 0),
              top1Id: results[0] ? `${results[0].docId}/${results[0].sectionId}` : "",
              top1HasForbiddenFact: results[0] ? checkFacts(results[0].content, [], testCase.forbiddenFacts ?? []).forbidden.length > 0 : false,
              top5Ids: ranked.map((r) => `${r.docId}/${r.sectionId}`),
            });
          }
        } finally {
          await knowledge.close();
          await db.query("DELETE FROM api_keys WHERE id = $1", [key.id]);
        }
        variants.push({
          variant, label, schema, indexId,
          chunking: { strategy: variant, maxChunkChars: base.maxChunkChars, chunkOverlapChars: base.chunkOverlapChars },
          handbookChunks: {
            count: handbook.length,
            meanWords: Math.round(handbook.reduce((a, b) => a + b, 0) / Math.max(1, handbook.length)),
            minWords: Math.min(...handbook),
            maxWords: Math.max(...handbook),
          },
          totalChunks: chunkRows.length, cases: caseRows, summary: summarise(caseRows, questions),
        });
      } finally {
        await db.close();
      }
    }

    // Consistency check: variant B has production settings, so it must rank like the production index.
    const production = loadResult<RetrievalResult>(RESULT_FILES.retrieval);
    const b = variants.find((v) => v.variant === "subsection");
    const differing: number[] = [];
    let compared = 0;
    let identicalTop3 = 0;
    if (production && b) {
      for (const row of production.rows.filter((r) => r.primary && r.id >= 15 && r.id <= 35)) {
        compared++;
        const mine = b.cases.find((c) => c.id === row.id);
        const theirs = row.results.map((r) => `${r.docId}/${r.sectionId}`);
        if (JSON.stringify(mine?.top5Ids) !== JSON.stringify(theirs)) differing.push(row.id);
        if (JSON.stringify(mine?.top5Ids.slice(0, 3)) === JSON.stringify(theirs.slice(0, 3))) identicalTop3++;
      }
    }

    const result: ChunkingResult = {
      meta: runMetadata(config, answerKeySha256),
      questions: questions.map((q) => q.id),
      note: "Both variants ingest the same 12 documents with the same embedding model, hybrid retrieval settings and cross-encoder, in separate PostgreSQL schemas. Only the Employee Handbook differs (it is the only document with ### subsections).",
      variants,
      productionConsistency: { comparedQuestions: compared, identicalTop5: compared - differing.length, identicalTop3, differing },
      tradeOffs: tradeOffs(variants),
      production: {
        strategy: base.strategy,
        note: `Production uses '${base.strategy}': ${base.strategy === "auto" ? `the Employee Handbook is indexed by ### subsection because it is long (auto threshold ${base.autoSubsectionMinWords} words)` : "chunking as configured"}.`,
      },
      droppedSchemas: !options.keepSchemas,
    };
    saveResult(RESULT_FILES.chunking, result);
    return result;
  } finally {
    if (!options.keepSchemas) {
      for (const schema of created) {
        // Only the schemas this run created, validated against a strict pattern; never `public`.
        if (SCHEMA_PATTERN.test(schema)) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      }
    }
    await admin.close();
  }
}

function summarise(rows: ChunkingCase[], questions: EvalCase[]): VariantSummary {
  const n = rows.length;
  const hits = (pick: (r: ChunkingCase) => number | null) => ({
    at1: rows.filter((r) => hitAt(pick(r), 1)).length,
    at3: rows.filter((r) => hitAt(pick(r), 3)).length,
    at5: rows.filter((r) => hitAt(pick(r), 5)).length,
  });
  const scores = rows.map((r) => r.bestScore).filter((s): s is number => s !== null);
  return {
    n,
    chapterHit: hits((r) => r.chapterRank), sectionHit: hits((r) => r.sectionRank), factHit: hits((r) => r.factRank),
    chapterMrr: rows.reduce((s, r) => s + reciprocalRank(r.chapterRank), 0) / n,
    factMrr: rows.reduce((s, r) => s + reciprocalRank(r.factRank), 0) / n,
    meanBestScore: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0,
    meanTop1Words: Math.round(rows.reduce((s, r) => s + r.top1Words, 0) / n),
    meanTop5Words: Math.round(rows.reduce((s, r) => s + r.top5Words, 0) / n),
    top1ForbiddenFact: rows.filter((r) => r.top1HasForbiddenFact).length,
    precisionTrapCases: rows
      .filter((r) => questions.find((q) => q.id === r.id)?.category === "precision-trap")
      .map((r) => ({ id: r.id, chapterRank: r.chapterRank, sectionRank: r.sectionRank, factRank: r.factRank, top1Id: r.top1Id, top1Words: r.top1Words })),
  };
}

/** Plain-language trade-offs built from the measured numbers, never from the aggregate hit rate alone. */
function tradeOffs(variants: ChunkingResult["variants"]): string[] {
  const a = variants.find((v) => v.variant === "chapter");
  const b = variants.find((v) => v.variant === "subsection");
  if (!a || !b) return [];
  const f = (n: number, d: number): string => `${n}/${d}`;
  return [
    `Granularity: the top result is ${a.summary.meanTop1Words} words on average for A and ${b.summary.meanTop1Words} for B; the five results total ${a.summary.meanTop5Words} words (A) versus ${b.summary.meanTop5Words} (B). Less text per result means less irrelevant text for the model to read and less chance of mixing neighbouring rules.`,
    `Citation specificity: with A a citation can name only a chapter, so an exact-section citation (as the answer key expects, e.g. 3.6) is reachable in ${f(a.summary.sectionHit.at5, a.summary.n)} questions; with B in ${f(b.summary.sectionHit.at5, b.summary.n)}.`,
    `Finding the right place: expected chapter within the top 5 - A ${f(a.summary.chapterHit.at5, a.summary.n)}, B ${f(b.summary.chapterHit.at5, b.summary.n)}; at rank 1 - A ${f(a.summary.chapterHit.at1, a.summary.n)}, B ${f(b.summary.chapterHit.at1, b.summary.n)}.`,
    `Having the facts in front of the model: all required facts within the top 5 - A ${f(a.summary.factHit.at5, a.summary.n)}, B ${f(b.summary.factHit.at5, b.summary.n)}; within the top 1 - A ${f(a.summary.factHit.at1, a.summary.n)}, B ${f(b.summary.factHit.at1, b.summary.n)}. A chapter can hold several related rules, which helps when a question spans neighbouring sections, but it also puts near-miss figures in the same passage.`,
    `Precision traps: the top result contains a trap figure in ${a.summary.top1ForbiddenFact} (A) versus ${b.summary.top1ForbiddenFact} (B) of ${a.summary.n} questions. See the per-question table for Q31 and Q35.`,
    "A long chunk can exceed what the cross-encoder reads at once, so the sentence that answers the question may be truncated and the chunk scored lower regardless of how relevant the chapter is (a cost of A that the hit rate alone does not show).",
    "Index size: B creates more, smaller chunks (more embeddings and more rerank candidates); A creates fewer. Both are small at this corpus size, so the measured differences above, not cost, should drive the choice.",
  ];
}
