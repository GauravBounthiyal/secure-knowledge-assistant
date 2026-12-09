import { assertAccessScope, type AccessScope } from "../../auth/access-scope.js";
import { authorizedDocumentsPredicate } from "../../knowledge/retrieval/chunk-columns.js";
import type { Queryable } from "../pool.js";

/** A source (document) the caller may read. Only fields that are safe to show are selected. */
export interface SourceSummary {
  /** Business document id, e.g. "hr-leave-policy". */
  documentId: string;
  title: string;
  version: string;
  /** Document date, YYYY-MM-DD. */
  date: string;
}

export interface SectionHeader {
  chunkIndex: number;
  sectionTitle: string;
  sectionPath: string;
  sectionNumber: string | null;
}

export interface DocumentSections {
  /** Database uuid of the document row (internal; used to fetch section text). */
  documentUuid: string;
  documentId: string;
  title: string;
  version: string;
  sections: SectionHeader[];
}

export interface SectionPart {
  chunkIndex: number;
  sectionTitle: string;
  sectionPath: string;
  content: string;
}

/**
 * Authorization-scoped reads for listing sources and reading sections.
 *
 * Every query applies the SAME access predicate as retrieval (current versions only, only
 * teams the scope may read) inside the SQL. There is deliberately no query that finds a
 * document without the scope, so "restricted" and "does not exist" are indistinguishable:
 * both simply return nothing.
 */
export interface SourceRepository {
  listSources(q: Queryable, scope: AccessScope): Promise<SourceSummary[]>;
  /** Headings (no text) of the readable, current version of one document; null if none. */
  findDocumentSections(q: Queryable, scope: AccessScope, documentId: string): Promise<DocumentSections | null>;
  /** Text of the given chunks of a readable document (the scope is applied again). */
  fetchSectionParts(
    q: Queryable,
    scope: AccessScope,
    documentUuid: string,
    chunkIndexes: number[],
  ): Promise<SectionPart[]>;
}

export function createSourceRepository(): SourceRepository {
  return {
    async listSources(q, scope) {
      assertAccessScope(scope);
      const { rows } = await q.query<{ doc_id: string; title: string; version: string; date: string }>(
        `SELECT d.doc_id, d.title, d.version, to_char(d.date, 'YYYY-MM-DD') AS date
           FROM documents d
          WHERE ${authorizedDocumentsPredicate(1)}
          ORDER BY d.title, d.doc_id`,
        [scope.allowedTeams],
      );
      return rows.map((row) => ({
        documentId: row.doc_id,
        title: row.title,
        version: row.version,
        date: row.date,
      }));
    },

    async findDocumentSections(q, scope, documentId) {
      assertAccessScope(scope);
      const { rows } = await q.query<{
        document_uuid: string;
        doc_id: string;
        title: string;
        version: string;
        chunk_index: number;
        section_title: string | null;
        section_path: string | null;
        section_number: string | null;
      }>(
        `SELECT d.id AS document_uuid, d.doc_id, d.title, d.version, c.chunk_index,
                c.section_title, c.section_path, c.metadata->>'sectionNumber' AS section_number
           FROM documents d
           JOIN document_chunks c ON c.document_id = d.id
          WHERE ${authorizedDocumentsPredicate(1)} AND d.doc_id = $2
          ORDER BY c.chunk_index`,
        [scope.allowedTeams, documentId],
      );
      const first = rows[0];
      if (first === undefined) return null;
      return {
        documentUuid: first.document_uuid,
        documentId: first.doc_id,
        title: first.title,
        version: first.version,
        sections: rows.map((row) => ({
          chunkIndex: row.chunk_index,
          sectionTitle: row.section_title ?? "",
          sectionPath: row.section_path ?? "",
          sectionNumber: row.section_number,
        })),
      };
    },

    async fetchSectionParts(q, scope, documentUuid, chunkIndexes) {
      assertAccessScope(scope);
      const { rows } = await q.query<{
        chunk_index: number;
        section_title: string | null;
        section_path: string | null;
        content: string;
      }>(
        `SELECT c.chunk_index, c.section_title, c.section_path, c.content
           FROM documents d
           JOIN document_chunks c ON c.document_id = d.id
          WHERE ${authorizedDocumentsPredicate(1)} AND d.id = $2::uuid AND c.chunk_index = ANY($3::int[])
          ORDER BY c.chunk_index`,
        [scope.allowedTeams, documentUuid, chunkIndexes],
      );
      return rows.map((row) => ({
        chunkIndex: row.chunk_index,
        sectionTitle: row.section_title ?? "",
        sectionPath: row.section_path ?? "",
        content: row.content,
      }));
    },
  };
}
