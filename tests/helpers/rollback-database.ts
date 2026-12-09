import type pg from "pg";
import type { Database } from "../../src/database/pool.js";
import { topicVector } from "./embeddings.js";

/**
 * Runs `fn` against a Database whose every query shares ONE connection inside a transaction
 * that is always rolled back. Anything the test seeds is visible to the code under test but
 * never committed, so tests cannot pollute or depend on persistent data.
 */
export async function withRollbackDatabase<T>(pool: pg.Pool, fn: (db: Database) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const db: Database = {
      query: (text, values) => client.query(text, values),
      transaction: (inner) => inner({ query: (text, values) => client.query(text, values) }),
      close: async () => {},
    };
    return await fn(db);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

export interface SeedChunk {
  sectionTitle: string;
  sectionPath?: string;
  content: string;
  /** Vector seed (see topicVector). Omit for a chunk with no embedding yet (NULL). */
  topic?: number;
  /** Chunk metadata, e.g. `{ sectionNumber: "19.3" }` as the real chunker records. */
  metadata?: Record<string, unknown>;
}

export interface SeedDocument {
  docId: string;
  title?: string;
  team: "hr" | "finance" | "all";
  version?: string;
  isCurrent?: boolean;
  chunks: SeedChunk[];
}

/** Inserts a document and chunks directly. Returns chunk ids in chunk order. */
export async function seedDocument(db: Database, doc: SeedDocument): Promise<string[]> {
  const inserted = await db.query<{ id: string }>(
    `INSERT INTO documents (doc_id, title, team, date, version, is_current, content_hash)
     VALUES ($1, $2, $3, '2026-01-01', $4, $5, $6) RETURNING id`,
    [doc.docId, doc.title ?? doc.docId, doc.team, doc.version ?? "1.0", doc.isCurrent ?? true, "0".repeat(64)],
  );
  const documentId = inserted.rows[0]?.id;
  const ids: string[] = [];
  for (const [index, chunk] of doc.chunks.entries()) {
    const row = await db.query<{ id: string }>(
      `INSERT INTO document_chunks (document_id, chunk_index, section_title, section_path, content, embedding, metadata)
       VALUES ($1, $2, $3, $4, $5, $6::vector, $7::jsonb) RETURNING id`,
      [
        documentId,
        index,
        chunk.sectionTitle,
        chunk.sectionPath ?? chunk.sectionTitle,
        chunk.content,
        chunk.topic === undefined ? null : JSON.stringify(topicVector(chunk.topic)),
        JSON.stringify(chunk.metadata ?? {}),
      ],
    );
    ids.push(row.rows[0]?.id as string);
  }
  return ids;
}
