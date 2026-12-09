import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { readFile, stat } from "node:fs/promises";
import type { Database, Queryable } from "../../database/pool.js";
import type {
  ChunkWrite,
  DocumentRepository,
  DocumentWrite,
  StoredDocument,
} from "../../database/repositories/document.repository.js";
import { compareVersions } from "../../shared/version.js";
import { chunkDocument } from "../chunking/section-chunker.js";
import { chunkingConfigSchema, type ChunkingConfig } from "../chunking/chunking.types.js";
import { parseDocument } from "./document-parser.js";
import { discoverDocumentFiles } from "./file-discovery.js";
import {
  DocumentValidationError,
  type IngestedDocumentResult,
  type IngestionSummary,
  type ParsedDocument,
  type RejectedFile,
} from "./ingestion.types.js";

const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface IngestionServiceDeps {
  db: Database;
  repository: DocumentRepository;
  /**
   * Directory of Markdown documents. Must come from trusted configuration:
   * the service deliberately has no method that accepts a path from a caller.
   */
  documentsDir: string;
  chunking?: Partial<ChunkingConfig>;
}

/**
 * Reads allow-listed Markdown files, validates and chunks them, and persists the
 * result. Safe to run repeatedly: unchanged documents are skipped, changed ones are
 * rewritten, new versions are added, and the highest version per doc_id is current.
 */
export class IngestionService {
  private readonly db: Database;
  private readonly repository: DocumentRepository;
  private readonly documentsDir: string;
  private readonly chunking: ChunkingConfig;

  constructor(deps: IngestionServiceDeps) {
    this.db = deps.db;
    this.repository = deps.repository;
    this.documentsDir = deps.documentsDir;
    this.chunking = chunkingConfigSchema.parse(deps.chunking ?? {});
  }

  async ingestAll(): Promise<IngestionSummary> {
    const discovered = await discoverDocumentFiles(this.documentsDir);
    const summary: IngestionSummary = {
      discovered: discovered.allowed.length + discovered.blocked.length,
      blocked: discovered.blocked,
      validated: 0,
      rejected: [],
      failed: [],
      added: 0,
      updated: 0,
      unchanged: 0,
      chunksCreated: 0,
      warnings: [],
      results: [],
    };

    const documents = await this.readAndValidate(discovered.allowed, summary);
    summary.validated = documents.length;

    // Oldest version first, so each transaction sees a consistent "latest so far".
    documents.sort(
      (a, b) =>
        a.metadata.docId.localeCompare(b.metadata.docId) ||
        compareVersions(a.metadata.version, b.metadata.version) ||
        a.sourceFile.localeCompare(b.sourceFile),
    );

    for (const document of documents) {
      try {
        const result = await this.db.transaction((tx) => this.ingestOne(tx, document));
        summary.results.push(result);
        summary[result.outcome] += 1;
        summary.chunksCreated += result.chunksCreated;
      } catch (error) {
        summary.failed.push({
          file: document.sourceFile,
          reasons: [`persistence failed and was rolled back: ${errorMessage(error)}`],
        });
      }
    }

    await this.finalizeCurrentFlags(summary, documents);
    return summary;
  }

  private async readAndValidate(files: string[], summary: IngestionSummary): Promise<ParsedDocument[]> {
    const parsed: ParsedDocument[] = [];

    for (const path of files) {
      const file = basename(path);
      try {
        if ((await stat(path)).size > MAX_FILE_BYTES) {
          throw new DocumentValidationError(file, [`file is larger than ${MAX_FILE_BYTES} bytes`]);
        }
        parsed.push(parseDocument(file, await readFile(path, "utf8")));
      } catch (error) {
        summary.rejected.push({
          file,
          reasons: error instanceof DocumentValidationError ? error.issues : [errorMessage(error)],
        });
      }
    }

    // Two files claiming the same (doc_id, version) are ambiguous: reject both.
    const byKey = new Map<string, ParsedDocument[]>();
    for (const document of parsed) {
      const key = `${document.metadata.docId}@${document.metadata.version}`;
      byKey.set(key, [...(byKey.get(key) ?? []), document]);
    }
    const accepted: ParsedDocument[] = [];
    for (const [key, group] of byKey) {
      if (group.length === 1 && group[0]) {
        accepted.push(group[0]);
        continue;
      }
      for (const document of group) {
        summary.rejected.push({
          file: document.sourceFile,
          reasons: [`duplicate doc_id/version ${key} appears in ${group.length} files`],
        });
      }
    }
    summary.rejected.sort(byFile);
    return accepted;
  }

  private async ingestOne(tx: Queryable, document: ParsedDocument): Promise<IngestedDocumentResult> {
    const { metadata } = document;
    const repo = this.repository;

    await repo.lockDocId(tx, metadata.docId);
    const existing = await repo.findByDocIdAndVersion(tx, metadata.docId, metadata.version);
    const documentId = existing?.id ?? randomUUID();

    const { strategy, chunks } = chunkDocument(
      {
        documentId,
        docId: metadata.docId,
        title: metadata.title,
        team: metadata.team,
        date: metadata.date,
        version: metadata.version,
        body: document.body,
      },
      this.chunking,
    );

    const write: DocumentWrite = {
      title: metadata.title,
      team: metadata.team,
      date: metadata.date,
      contentHash: document.contentHash,
      metadata: {
        frontMatter: document.frontMatter,
        sourceFile: document.sourceFile,
        chunking: { ...this.chunking },
      },
    };

    let outcome: IngestedDocumentResult["outcome"];
    let chunksCreated = 0;

    if (existing && existing.contentHash === document.contentHash && this.sameChunkingConfig(existing)) {
      outcome = "unchanged";
    } else {
      if (existing) {
        await repo.updateDocument(tx, existing.id, write);
        await repo.deleteChunks(tx, existing.id);
        outcome = "updated";
      } else {
        await repo.insertDocument(tx, documentId, metadata.docId, metadata.version, write);
        outcome = "added";
      }

      const rows: ChunkWrite[] = chunks.map((chunk) => ({
        documentId,
        chunkIndex: chunk.chunkIndex,
        sectionTitle: chunk.sectionTitle,
        sectionPath: chunk.sectionPath,
        content: chunk.content,
        metadata: {
          parentSection: chunk.parentSection,
          sectionNumber: chunk.sectionNumber,
          level: chunk.level,
          part: chunk.part,
          partCount: chunk.partCount,
          strategy,
        },
      }));
      chunksCreated = await repo.insertChunks(tx, rows);
    }

    // The highest version is current. Done for every document, including unchanged ones.
    const latest = pickLatest(await repo.listVersions(tx, metadata.docId));
    await repo.setCurrentVersion(tx, metadata.docId, latest.id);

    return {
      file: document.sourceFile,
      docId: metadata.docId,
      version: metadata.version,
      outcome,
      isCurrent: latest.id === documentId,
      chunksCreated,
    };
  }

  private sameChunkingConfig(existing: StoredDocument): boolean {
    const stored = existing.metadata["chunking"];
    if (typeof stored !== "object" || stored === null) return false;
    const record = stored as Record<string, unknown>;
    return (Object.keys(this.chunking) as (keyof ChunkingConfig)[]).every(
      (key) => record[key] === this.chunking[key],
    );
  }

  /** Re-reads the final is_current flags and flags disagreements with each file's `status`. */
  private async finalizeCurrentFlags(summary: IngestionSummary, documents: ParsedDocument[]): Promise<void> {
    const docIds = [...new Set(summary.results.map((result) => result.docId))];
    const current = new Map<string, string>();
    for (const docId of docIds) {
      for (const version of await this.repository.listVersions(this.db, docId)) {
        if (version.isCurrent) current.set(docId, version.version);
      }
    }

    for (const result of summary.results) {
      result.isCurrent = current.get(result.docId) === result.version;
      const status = documents
        .find((document) => document.sourceFile === result.file)
        ?.metadata.extra["status"]?.toLowerCase();
      if (status?.startsWith("superseded") && result.isCurrent) {
        summary.warnings.push(
          `${result.file}: front matter says "${status}" but version ${result.version} is the latest, so it is current`,
        );
      } else if (status === "current" && !result.isCurrent) {
        summary.warnings.push(
          `${result.file}: front matter says "current" but a newer version of ${result.docId} exists`,
        );
      }
    }
  }
}

function pickLatest(versions: StoredDocument[]): StoredDocument {
  const [first, ...rest] = versions;
  if (!first) throw new Error("document disappeared during ingestion");
  // Highest version wins; ties (e.g. "1" vs "1.0") fall back to the later date, then the string.
  const compare = (a: StoredDocument, b: StoredDocument): number =>
    compareVersions(a.version, b.version) ||
    a.date.localeCompare(b.date) ||
    a.version.localeCompare(b.version);
  return rest.reduce((best, candidate) => (compare(candidate, best) > 0 ? candidate : best), first);
}

const byFile = (a: RejectedFile, b: RejectedFile): number => a.file.localeCompare(b.file);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
