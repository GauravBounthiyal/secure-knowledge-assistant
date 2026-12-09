import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "../../src/database/pool.js";
import {
  createDocumentRepository,
  type DocumentRepository,
} from "../../src/database/repositories/document.repository.js";
import { IngestionService } from "../../src/knowledge/ingestion/ingestion.service.js";

/**
 * Integration tests against a real, migrated PostgreSQL (npm run migrate:up).
 * Opt-in: set TEST_DATABASE_URL. All test documents use the `itest-` doc_id prefix
 * and are deleted before and after each test; other data is never touched.
 */
const databaseUrl = process.env["TEST_DATABASE_URL"];

interface DocOptions {
  docId?: string;
  version?: string;
  team?: string;
  date?: string;
  status?: string;
  body?: string;
}

function documentText(options: DocOptions = {}): string {
  const {
    docId = "itest-leave",
    version = "1.0",
    team = "hr",
    date = "2026-01-01",
    status = "current",
    body = "# Leave\n\n## Annual Leave\n\n25 days.\n\n## Sick Leave\n\n10 days.\n",
  } = options;
  return `---\ntitle: Leave\ndoc_id: ${docId}\nteam: ${team}\ndate: ${date}\nversion: ${version}\nstatus: ${status}\n---\n\n${body}`;
}

describe.skipIf(!databaseUrl)("IngestionService (integration)", () => {
  let db: Database;
  let dir: string;
  const repository = createDocumentRepository();

  const service = (overrides: { repository?: DocumentRepository; chunking?: object } = {}): IngestionService =>
    new IngestionService({
      db,
      repository: overrides.repository ?? repository,
      documentsDir: dir,
      ...(overrides.chunking ? { chunking: overrides.chunking } : {}),
    });

  const write = (name: string, content: string): void => writeFileSync(join(dir, name), content);

  const cleanup = async (): Promise<void> => {
    await db.query("DELETE FROM documents WHERE doc_id LIKE 'itest-%'");
  };

  const versions = async (docId = "itest-leave") =>
    (
      await db.query<{ version: string; is_current: boolean; chunks: string }>(
        `SELECT d.version, d.is_current, count(c.id)::text AS chunks
           FROM documents d LEFT JOIN document_chunks c ON c.document_id = d.id
          WHERE d.doc_id = $1 GROUP BY d.id ORDER BY d.version`,
        [docId],
      )
    ).rows;

  beforeAll(() => {
    db = createDatabase(databaseUrl as string);
  });
  afterAll(async () => {
    await db.close();
  });
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "ska-ingest-"));
    await cleanup();
  });
  afterEach(async () => {
    await cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  it("adds a document and its chunks with NULL embeddings in deterministic order", async () => {
    write("leave.md", documentText());
    const summary = await service().ingestAll();

    expect(summary).toMatchObject({ discovered: 1, validated: 1, added: 1, updated: 0, unchanged: 0, chunksCreated: 2 });
    expect(summary.rejected).toEqual([]);

    const { rows } = await db.query<{
      chunk_index: number;
      section_title: string;
      section_path: string;
      embedding: string | null;
      metadata: Record<string, unknown>;
    }>(
      `SELECT c.chunk_index, c.section_title, c.section_path, c.embedding::text, c.metadata
         FROM document_chunks c JOIN documents d ON d.id = c.document_id
        WHERE d.doc_id = 'itest-leave' ORDER BY c.chunk_index`,
    );
    expect(rows.map((r) => [r.chunk_index, r.section_title])).toEqual([
      [0, "Annual Leave"],
      [1, "Sick Leave"],
    ]);
    expect(rows.every((r) => r.embedding === null)).toBe(true);
    expect(rows[0]?.metadata).toMatchObject({ parentSection: null, level: "chapter", part: 1, partCount: 1 });

    const doc = await db.query<{ metadata: { frontMatter: Record<string, string>; sourceFile: string } }>(
      "SELECT metadata FROM documents WHERE doc_id = 'itest-leave'",
    );
    expect(doc.rows[0]?.metadata.frontMatter).toMatchObject({ version: "1.0", status: "current", team: "hr" });
    expect(doc.rows[0]?.metadata.sourceFile).toBe("leave.md");
  });

  it("is idempotent: re-ingesting creates no duplicate documents or chunks", async () => {
    write("leave.md", documentText());
    await service().ingestAll();
    const before = await versions();

    const second = await service().ingestAll();
    expect(second).toMatchObject({ added: 0, updated: 0, unchanged: 1, chunksCreated: 0 });
    expect(await versions()).toEqual(before);
    expect(before).toEqual([{ version: "1.0", is_current: true, chunks: "2" }]);
  });

  it("detects a changed document, rewrites its chunks and keeps the same row", async () => {
    write("leave.md", documentText());
    await service().ingestAll();
    const before = await db.query<{ id: string; content_hash: string }>(
      "SELECT id, content_hash FROM documents WHERE doc_id = 'itest-leave'",
    );

    write("leave.md", documentText({ body: "# Leave\n\n## Annual Leave\n\n30 days.\n\n## Sick Leave\n\n10 days.\n\n## Parental Leave\n\n16 weeks.\n" }));
    const second = await service().ingestAll();
    expect(second).toMatchObject({ added: 0, updated: 1, unchanged: 0, chunksCreated: 3 });

    const after = await db.query<{ id: string; content_hash: string }>(
      "SELECT id, content_hash FROM documents WHERE doc_id = 'itest-leave'",
    );
    expect(after.rows[0]?.id).toBe(before.rows[0]?.id);
    expect(after.rows[0]?.content_hash).not.toBe(before.rows[0]?.content_hash);
    expect(await versions()).toEqual([{ version: "1.0", is_current: true, chunks: "3" }]);

    const text = await db.query<{ content: string }>(
      "SELECT c.content FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE d.doc_id = 'itest-leave' AND c.chunk_index = 0",
    );
    expect(text.rows[0]?.content).toContain("30 days");
  });

  it("re-chunks when the chunking configuration changes", async () => {
    write("leave.md", documentText());
    await service().ingestAll();
    const second = await service({ chunking: { maxChunkChars: 3000 } }).ingestAll();
    expect(second.updated).toBe(1);
    const third = await service({ chunking: { maxChunkChars: 3000 } }).ingestAll();
    expect(third.unchanged).toBe(1);
  });

  it("keeps history: a new version becomes current and the old one is preserved", async () => {
    write("leave_v1.md", documentText({ version: "1.0", status: "superseded by version 2.0" }));
    await service().ingestAll();
    write("leave_v2.md", documentText({ version: "2.0", body: "# Leave\n\n## Annual Leave\n\n30 days.\n" }));

    const summary = await service().ingestAll();
    expect(summary).toMatchObject({ added: 1, unchanged: 1 });
    expect(await versions()).toEqual([
      { version: "1.0", is_current: false, chunks: "2" },
      { version: "2.0", is_current: true, chunks: "1" },
    ]);
    expect(summary.warnings).toEqual([]);
  });

  it("ingests v1 and v2 from one run in either file order with exactly one current version", async () => {
    write("a_v2.md", documentText({ version: "2.0" }));
    write("b_v1.md", documentText({ version: "1.0" }));
    await service().ingestAll();
    const rows = await versions();
    expect(rows.filter((r) => r.is_current)).toEqual([{ version: "2.0", is_current: true, chunks: "2" }]);
    expect(rows).toHaveLength(2);
  });

  it("does not make an older version current when it is ingested after a newer one", async () => {
    write("leave_v2.md", documentText({ version: "2.0" }));
    await service().ingestAll();
    write("leave_v1.md", documentText({ version: "1.0" }));
    await service().ingestAll();
    expect(await versions()).toEqual([
      { version: "1.0", is_current: false, chunks: "2" },
      { version: "2.0", is_current: true, chunks: "2" },
    ]);
  });

  it("compares versions numerically (1.10 is newer than 1.9)", async () => {
    write("a.md", documentText({ version: "1.9" }));
    write("b.md", documentText({ version: "1.10" }));
    await service().ingestAll();
    expect((await versions()).filter((r) => r.is_current).map((r) => r.version)).toEqual(["1.10"]);
  });

  it("warns when the front matter status disagrees with the version ordering", async () => {
    write("leave_v1.md", documentText({ version: "1.0", status: "superseded by version 2.0" }));
    const summary = await service().ingestAll();
    expect(summary.warnings[0]).toMatch(/leave_v1\.md.*superseded.*current/);
  });

  it("never ingests test_questions_all.md, even with valid front matter", async () => {
    write("leave.md", documentText());
    write("test_questions_all.md", documentText({ docId: "itest-answer-key", body: "# Q\n\n## Q1\n\nAnswer: 42\n" }));

    const summary = await service().ingestAll();
    expect(summary.discovered).toBe(2);
    expect(summary.blocked.map((b) => b.file)).toEqual(["test_questions_all.md"]);
    expect(summary.validated).toBe(1);

    const leaked = await db.query("SELECT 1 FROM documents WHERE doc_id = 'itest-answer-key'");
    expect(leaked.rows).toHaveLength(0);
    const leakedChunks = await db.query("SELECT 1 FROM document_chunks WHERE content LIKE '%Answer: 42%'");
    expect(leakedChunks.rows).toHaveLength(0);
  });

  it("rejects invalid documents with reasons but still ingests the valid ones", async () => {
    write("good.md", documentText());
    write("bad_team.md", documentText({ docId: "itest-bad-team", team: "engineering" }));
    write("no_front_matter.md", "# Nothing\n\n## Here\n\ntext\n");

    const summary = await service().ingestAll();
    expect(summary).toMatchObject({ discovered: 3, validated: 1, added: 1 });
    expect(summary.rejected.map((r) => r.file)).toEqual(["bad_team.md", "no_front_matter.md"]);
    expect(summary.rejected[0]?.reasons.join()).toMatch(/team/);
    const rows = await db.query("SELECT 1 FROM documents WHERE doc_id = 'itest-bad-team'");
    expect(rows.rows).toHaveLength(0);
  });

  it("rejects two files that claim the same doc_id and version", async () => {
    write("one.md", documentText());
    write("two.md", documentText({ body: "# Other\n\n## Different\n\ntext\n" }));
    const summary = await service().ingestAll();
    expect(summary.validated).toBe(0);
    expect(summary.rejected.map((r) => r.file)).toEqual(["one.md", "two.md"]);
    expect(await versions()).toEqual([]);
  });

  it("survives two concurrent ingestion runs without duplicates or errors", async () => {
    write("leave.md", documentText());
    const [a, b] = await Promise.all([service().ingestAll(), service().ingestAll()]);
    expect(a.failed).toEqual([]);
    expect(b.failed).toEqual([]);
    expect(a.added + b.added).toBe(1);
    expect(await versions()).toEqual([{ version: "1.0", is_current: true, chunks: "2" }]);
  });

  describe("transaction rollback", () => {
    const failingChunks: DocumentRepository = {
      ...repository,
      insertChunks: async () => {
        throw new Error("simulated chunk insert failure");
      },
    };

    it("leaves no document behind when persisting a new document fails", async () => {
      write("leave.md", documentText());
      const summary = await service({ repository: failingChunks }).ingestAll();

      expect(summary.added).toBe(0);
      expect(summary.failed).toHaveLength(1);
      expect(summary.failed[0]?.reasons[0]).toMatch(/rolled back.*simulated chunk insert failure/);
      expect(await versions()).toEqual([]);
    });

    it("keeps the previous document and chunks intact when an update fails midway", async () => {
      write("leave.md", documentText());
      await service().ingestAll();
      const before = await db.query("SELECT id, content_hash, metadata FROM documents WHERE doc_id = 'itest-leave'");

      write("leave.md", documentText({ body: "# Leave\n\n## Changed\n\nNew text.\n" }));
      // deleteChunks has already run when insertChunks throws: the delete must be rolled back too.
      const summary = await service({ repository: failingChunks }).ingestAll();

      expect(summary.failed).toHaveLength(1);
      expect(summary.updated).toBe(0);
      expect(await versions()).toEqual([{ version: "1.0", is_current: true, chunks: "2" }]);
      const after = await db.query("SELECT id, content_hash, metadata FROM documents WHERE doc_id = 'itest-leave'");
      expect(after.rows).toEqual(before.rows);
    });

    it("rolls back a new version's insert and keeps the old version current", async () => {
      write("leave_v1.md", documentText({ version: "1.0" }));
      await service().ingestAll();
      write("leave_v2.md", documentText({ version: "2.0" }));
      await service({ repository: failingChunks }).ingestAll();
      expect(await versions()).toEqual([{ version: "1.0", is_current: true, chunks: "2" }]);
    });

    it("continues with other documents after one fails", async () => {
      write("a.md", documentText({ docId: "itest-a" }));
      write("b.md", documentText({ docId: "itest-b" }));
      let calls = 0;
      const flaky: DocumentRepository = {
        ...repository,
        insertChunks: (q, chunks) => {
          if (++calls === 1) throw new Error("first document fails");
          return repository.insertChunks(q, chunks);
        },
      };
      const summary = await service({ repository: flaky }).ingestAll();
      expect(summary).toMatchObject({ added: 1 });
      expect(summary.failed.map((f) => f.file)).toEqual(["a.md"]);
      expect(await versions("itest-a")).toEqual([]);
      expect(await versions("itest-b")).toHaveLength(1);
    });
  });
});
