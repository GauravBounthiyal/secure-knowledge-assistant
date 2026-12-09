import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChunkEmbeddingRepository } from "../../src/database/repositories/chunk-embedding.repository.js";
import { EmbeddingService } from "../../src/knowledge/embeddings/embedding.service.js";
import { EmbeddingError } from "../../src/knowledge/embeddings/embedding.types.js";
import { DIMS, FakeEmbeddingProvider, topicVector } from "../helpers/embeddings.js";
import { seedDocument, withRollbackDatabase } from "../helpers/rollback-database.js";
import type { Database } from "../../src/database/pool.js";

/**
 * Real PostgreSQL + pgvector. Opt-in via TEST_DATABASE_URL (after `npm run migrate:up`).
 * Each test runs in a transaction that is rolled back, so nothing persists.
 */
const databaseUrl = process.env["TEST_DATABASE_URL"];
const repository = createChunkEmbeddingRepository();

describe.skipIf(!databaseUrl)("embedding generation (integration)", () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: databaseUrl });
  });
  afterAll(async () => {
    await pool.end();
  });

  const makeService = (db: Database, provider: FakeEmbeddingProvider, batchSize = 2) =>
    new EmbeddingService({ db, repository, provider, batchSize, concurrency: 2 });

  const state = async (db: Database, ids: string[]) =>
    (
      await db.query<{ id: string; dims: number | null }>(
        "SELECT id, vector_dims(embedding) AS dims FROM document_chunks WHERE id = ANY($1::uuid[])",
        [ids],
      )
    ).rows;

  async function seedScenario(db: Database) {
    const current = await seedDocument(db, {
      docId: "itest-embed-current",
      team: "hr",
      version: "2.0",
      chunks: [
        { sectionTitle: "A", content: "alpha text" },
        { sectionTitle: "B", content: "bravo text" },
        { sectionTitle: "C", content: "charlie text" },
        { sectionTitle: "Already embedded", content: "delta text", topic: 9 },
      ],
    });
    const superseded = await seedDocument(db, {
      docId: "itest-embed-current",
      team: "hr",
      version: "1.0",
      isCurrent: false,
      chunks: [
        { sectionTitle: "Old A", content: "old alpha" },
        { sectionTitle: "Old B", content: "old bravo" },
      ],
    });
    return { current, superseded };
  }

  it("embeds only NULL-embedding chunks of current versions, with exactly 768 dimensions", async () => {
    await withRollbackDatabase(pool, async (db) => {
      const { current, superseded } = await seedScenario(db);
      const provider = new FakeEmbeddingProvider();
      const summary = await makeService(db, provider).embedPendingChunks();

      expect(summary.failed).toEqual([]);
      expect(summary.embedded).toBe(summary.pending);
      expect(summary.pending).toBeGreaterThanOrEqual(3);

      const rows = await state(db, current);
      expect(rows.every((r) => r.dims === DIMS)).toBe(true);

      // Superseded versions are ignored and keep a NULL embedding (history preserved, not deleted).
      const old = await state(db, superseded);
      expect(old).toHaveLength(2);
      expect(old.every((r) => r.dims === null)).toBe(true);
      expect(summary.skippedSuperseded).toBeGreaterThanOrEqual(2);
      const sent = provider.calls.flatMap((c) => c.texts).join("\n");
      expect(sent).not.toContain("old alpha");
      expect(sent).toContain("alpha text");
    });
  });

  it("does not regenerate or overwrite an existing embedding", async () => {
    await withRollbackDatabase(pool, async (db) => {
      const { current } = await seedScenario(db);
      const before = (await db.query<{ e: string }>("SELECT embedding::text AS e FROM document_chunks WHERE id = $1", [current[3]])).rows[0]?.e;
      const provider = new FakeEmbeddingProvider();
      await makeService(db, provider).embedPendingChunks();
      const after = (await db.query<{ e: string }>("SELECT embedding::text AS e FROM document_chunks WHERE id = $1", [current[3]])).rows[0]?.e;
      expect(before).toBeDefined();
      expect(after).toBe(before);
      expect(provider.calls.flatMap((c) => c.texts).join("\n")).not.toContain("delta text");
    });
  });

  it("is idempotent: the second run has nothing to do", async () => {
    await withRollbackDatabase(pool, async (db) => {
      await seedScenario(db);
      await makeService(db, new FakeEmbeddingProvider()).embedPendingChunks();
      const provider = new FakeEmbeddingProvider();
      const second = await makeService(db, provider).embedPendingChunks();
      expect(second).toMatchObject({ pending: 0, embedded: 0, batches: 0, failed: [] });
      expect(provider.calls).toEqual([]);
    });
  });

  it("resumes after a failure: stored embeddings are kept and only the rest are generated", async () => {
    await withRollbackDatabase(pool, async (db) => {
      const { current } = await seedScenario(db);
      let call = 0;
      const flaky = new FakeEmbeddingProvider({
        onEmbed: () => {
          if (++call > 1) throw new EmbeddingError("temporary outage", true);
        },
      });
      const first = await makeService(db, flaky, 1).embedPendingChunks();
      expect(first.embedded).toBe(1);
      expect(first.failed.length).toBeGreaterThan(0);

      const healthy = new FakeEmbeddingProvider();
      const second = await makeService(db, healthy, 1).embedPendingChunks();
      expect(second.failed).toEqual([]);
      expect(second.embedded).toBe(first.failed.length);
      expect((await state(db, current)).every((r) => r.dims === DIMS)).toBe(true);
    });
  });

  it("never stores a wrong-sized embedding, even if the service check were bypassed (database backstop)", async () => {
    await withRollbackDatabase(pool, async (db) => {
      const { current } = await seedScenario(db);
      await expect(
        repository.saveEmbeddings(db, [{ chunkId: current[0] as string, embedding: new Array(10).fill(0.1) }]),
      ).rejects.toThrow(/expected 768 dimensions/);
    });
  });
});
