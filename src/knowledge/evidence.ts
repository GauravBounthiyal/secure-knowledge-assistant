import type { KnowledgeChunk } from "./knowledge.service.js";

/** Longest passage text returned to a client; the full section is available via get_document_section. */
export const SNIPPET_MAX_CHARS = 1200;

/** Where a passage comes from. Only readable documents ever produce one. */
export interface Citation {
  documentId: string;
  documentTitle: string;
  version: string;
  sectionId: string;
  sectionTitle: string;
  sectionPath: string;
}

/** A retrieved passage. Retrieval evidence only: it says nothing about whether it answers the question. */
export interface EvidenceItem {
  /** 1-based position after reranking. */
  rank: number;
  /** Cross-encoder relevance score (higher = more relevant; roughly > 0 means relevant). */
  relevanceScore: number;
  citation: Citation;
  snippet: string;
  snippetTruncated: boolean;
}

export interface SourceRef {
  documentId: string;
  documentTitle: string;
  version: string;
}

export function toCitation(chunk: KnowledgeChunk): Citation {
  return {
    documentId: chunk.docId,
    documentTitle: chunk.documentTitle,
    version: chunk.version,
    sectionId: chunk.sectionId,
    sectionTitle: chunk.sectionTitle,
    sectionPath: chunk.sectionPath,
  };
}

function truncate(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  let cut = text.slice(0, max);
  // Do not end on half of a surrogate pair.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return { text: `${cut.trimEnd()}…`, truncated: true };
}

/** The one place retrieved chunks become client-facing evidence (REST and MCP both use it). */
export function toEvidenceItems(chunks: KnowledgeChunk[]): EvidenceItem[] {
  return chunks.map((chunk, index) => {
    const { text, truncated } = truncate(chunk.content, SNIPPET_MAX_CHARS);
    return {
      rank: index + 1,
      relevanceScore: chunk.relevanceScore,
      citation: toCitation(chunk),
      snippet: text,
      snippetTruncated: truncated,
    };
  });
}

/** Distinct documents behind a set of evidence items, in first-seen order. */
export function toSourceRefs(items: EvidenceItem[]): SourceRef[] {
  const seen = new Map<string, SourceRef>();
  for (const { citation } of items) {
    if (!seen.has(citation.documentId)) {
      seen.set(citation.documentId, {
        documentId: citation.documentId,
        documentTitle: citation.documentTitle,
        version: citation.version,
      });
    }
  }
  return [...seen.values()];
}
