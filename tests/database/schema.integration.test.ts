import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Integration tests against a real, already-migrated PostgreSQL + pgvector.
 * Opt-in: set TEST_DATABASE_URL (after `npm run migrate:up`). Skipped otherwise.
 * Every write happens inside a transaction that is rolled back.
 */
const databaseUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("database schema (integration)", () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    await pool.end();
  });

  /** Runs `fn` in a transaction and always rolls back. */
  async function inRollback<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      return await fn(client);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  /** Expects the statement to fail, using a savepoint so the transaction stays usable. */
  async function expectRejected(
    client: pg.PoolClient,
    text: string,
    values: unknown[],
    pattern: RegExp,
  ): Promise<void> {
    await client.query("SAVEPOINT attempt");
    await expect(client.query(text, values)).rejects.toThrow(pattern);
    await client.query("ROLLBACK TO SAVEPOINT attempt");
  }

  const vectorLiteral = (dims: number): string => `[${Array(dims).fill(0.1).join(",")}]`;

  it("has the pgvector extension and all tables", async () => {
    const ext = await pool.query("SELECT 1 FROM pg_extension WHERE extname = 'vector'");
    expect(ext.rowCount).toBe(1);
    const tables = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual(
      expect.arrayContaining(["api_keys", "documents", "document_chunks", "audit_logs"]),
    );
  });

  it("enforces api_keys constraints", async () => {
    await inRollback(async (client) => {
      const hash = "a".repeat(64);
      await client.query("INSERT INTO api_keys (key_hash, team) VALUES ($1, 'hr')", [hash]);
      await expectRejected(
        client,
        "INSERT INTO api_keys (key_hash, team) VALUES ($1, 'hr')",
        [hash],
        /api_keys_key_hash_unique/,
      );
      await expectRejected(
        client,
        "INSERT INTO api_keys (key_hash, team) VALUES ('not-a-hash', 'hr')",
        [],
        /api_keys_key_hash_format/,
      );
      await expectRejected(
        client,
        "INSERT INTO api_keys (key_hash, team, status) VALUES ($1, 'hr', 'revoked')",
        ["b".repeat(64)],
        /api_keys_revoked_consistency/,
      );
    });
  });

  it("allows only one current version per doc_id", async () => {
    await inRollback(async (client) => {
      const insert =
        "INSERT INTO documents (doc_id, title, team, date, version, is_current) VALUES ('D1', 't', 'hr', '2024-01-01', $1, $2)";
      await client.query(insert, ["1.0", true]);
      await client.query(insert, ["0.9", false]);
      await expectRejected(client, insert, ["2.0", true], /documents_one_current_per_doc_id_idx/);
      await expectRejected(client, insert, ["1.0", false], /documents_doc_id_version_unique/);
    });
  });

  it("stores 768-dim embeddings, rejects other sizes, and cascades deletes", async () => {
    await inRollback(async (client) => {
      const doc = await client.query<{ id: string }>(
        "INSERT INTO documents (doc_id, title, team, date, version) VALUES ('D2', 't', 'hr', '2024-01-01', '1') RETURNING id",
      );
      const documentId = doc.rows[0]?.id;
      const insert =
        "INSERT INTO document_chunks (document_id, chunk_index, content, embedding) VALUES ($1, $2, 'text', $3)";

      await client.query(insert, [documentId, 0, vectorLiteral(768)]);
      await expectRejected(client, insert, [documentId, 1, vectorLiteral(767)], /expected 768 dimensions/);
      await expectRejected(client, insert, [documentId, 0, vectorLiteral(768)], /document_chunks_document_chunk_unique/);

      // Cosine-distance query exercises the vector operators / HNSW index definition.
      const nearest = await client.query(
        "SELECT chunk_index FROM document_chunks ORDER BY embedding <=> $1 LIMIT 1",
        [vectorLiteral(768)],
      );
      expect(nearest.rows).toEqual([{ chunk_index: 0 }]);

      await client.query("DELETE FROM documents WHERE id = $1", [documentId]);
      const remaining = await client.query("SELECT 1 FROM document_chunks WHERE document_id = $1", [documentId]);
      expect(remaining.rowCount).toBe(0);
    });
  });

  it("accepts audit logs and rejects negative latency", async () => {
    await inRollback(async (client) => {
      await client.query(
        "INSERT INTO audit_logs (team, tool, query, outcome, latency_ms) VALUES ('hr', 'ask', 'q', 'success', 12)",
      );
      await client.query("INSERT INTO audit_logs (tool, outcome) VALUES ('ask', 'denied')");
      await expectRejected(
        client,
        "INSERT INTO audit_logs (tool, outcome, latency_ms) VALUES ('ask', 'success', -1)",
        [],
        /audit_logs_latency_nonneg/,
      );
    });
  });
});
