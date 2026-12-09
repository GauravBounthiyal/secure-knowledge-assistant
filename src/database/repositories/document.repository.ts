import type { Queryable } from "../pool.js";

export interface StoredDocument {
  id: string;
  docId: string;
  version: string;
  /** YYYY-MM-DD */
  date: string;
  isCurrent: boolean;
  contentHash: string | null;
  metadata: Record<string, unknown>;
}

export interface DocumentWrite {
  title: string;
  team: string;
  date: string;
  contentHash: string;
  metadata: Record<string, unknown>;
}

export interface ChunkWrite {
  documentId: string;
  chunkIndex: number;
  sectionTitle: string;
  sectionPath: string;
  content: string;
  metadata: Record<string, unknown>;
}

/**
 * Persistence operations for documents and their chunks. Every method takes the
 * `Queryable` to run on, so callers decide the transaction boundary.
 */
export interface DocumentRepository {
  /** Serialises concurrent ingestion of the same doc_id until the transaction ends. */
  lockDocId(q: Queryable, docId: string): Promise<void>;
  findByDocIdAndVersion(q: Queryable, docId: string, version: string): Promise<StoredDocument | null>;
  listVersions(q: Queryable, docId: string): Promise<StoredDocument[]>;
  /** Inserts a non-current document; call setCurrentVersion afterwards. */
  insertDocument(q: Queryable, id: string, docId: string, version: string, doc: DocumentWrite): Promise<void>;
  updateDocument(q: Queryable, id: string, doc: DocumentWrite): Promise<void>;
  deleteChunks(q: Queryable, documentId: string): Promise<void>;
  /** Inserts chunks with NULL embeddings (embedded in a later step). Returns the count inserted. */
  insertChunks(q: Queryable, chunks: ChunkWrite[]): Promise<number>;
  /** Makes `id` the only current version of `docId`. */
  setCurrentVersion(q: Queryable, docId: string, id: string): Promise<void>;
}

interface DocumentRow {
  id: string;
  doc_id: string;
  version: string;
  date: string;
  is_current: boolean;
  content_hash: string | null;
  metadata: Record<string, unknown>;
}

const DOCUMENT_COLUMNS =
  "id, doc_id, version, to_char(date, 'YYYY-MM-DD') AS date, is_current, content_hash, metadata";

function toStored(row: DocumentRow): StoredDocument {
  return {
    id: row.id,
    docId: row.doc_id,
    version: row.version,
    date: row.date,
    isCurrent: row.is_current,
    contentHash: row.content_hash,
    metadata: row.metadata,
  };
}

export function createDocumentRepository(): DocumentRepository {
  return {
    async lockDocId(q, docId) {
      await q.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [docId]);
    },

    async findByDocIdAndVersion(q, docId, version) {
      const { rows } = await q.query<DocumentRow>(
        `SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE doc_id = $1 AND version = $2`,
        [docId, version],
      );
      return rows[0] ? toStored(rows[0]) : null;
    },

    async listVersions(q, docId) {
      const { rows } = await q.query<DocumentRow>(
        `SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE doc_id = $1`,
        [docId],
      );
      return rows.map(toStored);
    },

    async insertDocument(q, id, docId, version, doc) {
      await q.query(
        `INSERT INTO documents (id, doc_id, title, team, date, version, is_current, content_hash, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, false, $7, $8::jsonb)`,
        [id, docId, doc.title, doc.team, doc.date, version, doc.contentHash, JSON.stringify(doc.metadata)],
      );
    },

    async updateDocument(q, id, doc) {
      await q.query(
        `UPDATE documents
            SET title = $2, team = $3, date = $4, content_hash = $5, metadata = $6::jsonb
          WHERE id = $1`,
        [id, doc.title, doc.team, doc.date, doc.contentHash, JSON.stringify(doc.metadata)],
      );
    },

    async deleteChunks(q, documentId) {
      await q.query("DELETE FROM document_chunks WHERE document_id = $1", [documentId]);
    },

    async insertChunks(q, chunks) {
      if (chunks.length === 0) return 0;
      const { rows } = await q.query<{ id: string }>(
        `INSERT INTO document_chunks (document_id, chunk_index, section_title, section_path, content, metadata)
         SELECT c.document_id, c.chunk_index, c.section_title, c.section_path, c.content, c.metadata
           FROM unnest($1::uuid[], $2::int[], $3::text[], $4::text[], $5::text[], $6::jsonb[])
                AS c(document_id, chunk_index, section_title, section_path, content, metadata)
         RETURNING id`,
        [
          chunks.map((c) => c.documentId),
          chunks.map((c) => c.chunkIndex),
          chunks.map((c) => c.sectionTitle),
          chunks.map((c) => c.sectionPath),
          chunks.map((c) => c.content),
          chunks.map((c) => JSON.stringify(c.metadata)),
        ],
      );
      return rows.length;
    },

    async setCurrentVersion(q, docId, id) {
      // Demote first: the partial unique index allows only one current row per doc_id.
      await q.query("UPDATE documents SET is_current = false WHERE doc_id = $1 AND id <> $2 AND is_current", [
        docId,
        id,
      ]);
      await q.query("UPDATE documents SET is_current = true WHERE id = $1 AND NOT is_current", [id]);
    },
  };
}
