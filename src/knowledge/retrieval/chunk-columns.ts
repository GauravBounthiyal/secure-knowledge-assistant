import type { RetrievedChunk } from "./retrieval.types.js";
import type { Team } from "../../shared/teams.js";

/** Columns selected by every search (aliases: c = document_chunks, d = documents). */
export const CHUNK_COLUMNS = `
  c.id AS chunk_id, d.id AS document_id, d.doc_id, d.title, d.team, d.version,
  to_char(d.date, 'YYYY-MM-DD') AS date, c.chunk_index, c.section_title, c.section_path,
  c.content, c.metadata`;

/**
 * The access rules every search must apply INSIDE its SQL. Both vector and keyword search
 * use this one predicate so they can never diverge:
 *   - only the current version of a document is searchable
 *   - only documents of teams the caller may read
 * `teamsParam` is the 1-based position of the text[] parameter holding the allowed teams.
 */
export function authorizedDocumentsPredicate(teamsParam: number): string {
  return `d.is_current = true AND d.team = ANY($${teamsParam}::text[])`;
}

export interface ChunkRow {
  chunk_id: string;
  document_id: string;
  doc_id: string;
  title: string;
  team: Team;
  version: string;
  date: string;
  chunk_index: number;
  section_title: string;
  section_path: string;
  content: string;
  metadata: Record<string, unknown>;
}

export function toRetrievedChunk(row: ChunkRow): RetrievedChunk {
  return {
    chunkId: row.chunk_id,
    documentId: row.document_id,
    docId: row.doc_id,
    title: row.title,
    team: row.team,
    version: row.version,
    date: row.date,
    chunkIndex: row.chunk_index,
    sectionTitle: row.section_title,
    sectionPath: row.section_path,
    content: row.content,
    metadata: row.metadata,
  };
}
