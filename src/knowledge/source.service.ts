import { z } from "zod";
import { assertAccessScope, type AccessScope } from "../auth/access-scope.js";
import type { Queryable } from "../database/pool.js";
import type { SourceRepository, SourceSummary } from "../database/repositories/source.repository.js";
import { normalizeSectionId, sectionIdOf } from "./section-id.js";

export const sectionRequestSchema = z.object({
  documentId: z.string().trim().min(1, "document_id must not be empty").max(100, "document_id is too long"),
  sectionId: z.string().trim().min(1, "section_id must not be empty").max(150, "section_id is too long"),
});
export type SectionRequest = z.infer<typeof sectionRequestSchema>;

/** One section of one readable document, with its full text. */
export interface DocumentSection {
  documentId: string;
  documentTitle: string;
  version: string;
  sectionId: string;
  sectionTitle: string;
  sectionPath: string;
  content: string;
}

/**
 * Lists readable sources and reads sections, for an authenticated AccessScope. Independent of
 * REST and MCP. Returns null for a section that does not exist OR is not readable, with no way
 * to tell the two apart.
 */
export class SourceService {
  constructor(
    private readonly db: Queryable,
    private readonly repository: SourceRepository,
  ) {}

  listSources(scope: AccessScope): Promise<SourceSummary[]> {
    assertAccessScope(scope);
    return this.repository.listSources(this.db, scope);
  }

  async getSection(scope: AccessScope, rawRequest: SectionRequest): Promise<DocumentSection | null> {
    assertAccessScope(scope);
    const { documentId, sectionId } = sectionRequestSchema.parse(rawRequest);

    // 1. Headings of the readable document. Restricted and missing documents both yield null here,
    //    before any metadata or text is read.
    const document = await this.repository.findDocumentSections(this.db, scope, documentId);
    if (document === null) return null;

    // 2. Pick the section; parts of one oversized section share a path and are read in order.
    const wanted = normalizeSectionId(sectionId);
    const matching = document.sections.filter(
      (section) => sectionIdOf({ sectionNumber: section.sectionNumber, sectionTitle: section.sectionTitle }) === wanted,
    );
    const first = matching[0];
    if (first === undefined) return null;
    const chunkIndexes = matching.filter((section) => section.sectionPath === first.sectionPath).map((s) => s.chunkIndex);

    // 3. Fetch the text (scope applied again inside the query).
    const parts = await this.repository.fetchSectionParts(this.db, scope, document.documentUuid, chunkIndexes);
    if (parts.length === 0) return null;

    return {
      documentId: document.documentId,
      documentTitle: document.title,
      version: document.version,
      sectionId: wanted,
      sectionTitle: first.sectionTitle,
      sectionPath: first.sectionPath,
      content: parts.map((part) => part.content).join("\n\n"),
    };
  }
}
