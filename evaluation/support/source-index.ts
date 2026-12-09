import type { Database } from "../../src/database/pool.js";
import { sectionIdOf } from "../../src/knowledge/section-id.js";
import type { Team } from "../../src/shared/teams.js";

export interface SourceSection {
  docId: string;
  title: string;
  team: Team;
  version: string;
  sectionId: string;
  content: string;
}

/**
 * Every section of every CURRENT document, read straight from the database. This is the
 * evaluator's own ground-truth view of what the sources say (used to sanity-check fixtures and to
 * check answers independently); it is not an application path and no application code calls it.
 */
export async function loadSourceSections(db: Database): Promise<Map<string, SourceSection>> {
  const { rows } = await db.query<{
    doc_id: string; title: string; team: Team; version: string; section_title: string; section_number: string | null; content: string;
  }>(
    `SELECT d.doc_id, d.title, d.team, d.version, c.section_title, c.metadata->>'sectionNumber' AS section_number, c.content
       FROM document_chunks c JOIN documents d ON d.id = c.document_id
      WHERE d.is_current ORDER BY d.doc_id, c.chunk_index`,
  );
  const sections = new Map<string, SourceSection>();
  for (const row of rows) {
    const sectionId = sectionIdOf({ sectionNumber: row.section_number ?? undefined, sectionTitle: row.section_title });
    const key = sectionKey(row.doc_id, sectionId);
    const existing = sections.get(key);
    if (existing) existing.content += `\n\n${row.content}`;
    else sections.set(key, { docId: row.doc_id, title: row.title, team: row.team, version: row.version, sectionId, content: row.content });
  }
  return sections;
}

export const sectionKey = (docId: string, sectionId: string): string => `${docId}::${sectionId}`;
