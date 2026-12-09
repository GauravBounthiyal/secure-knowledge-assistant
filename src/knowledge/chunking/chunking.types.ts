import { z } from "zod";
import type { Team } from "../../shared/teams.js";

/**
 * - chapter:    one chunk per `##` section (its `###` subsections stay inside it).
 * - subsection: one chunk per `###` subsection; the `##` chapter is preserved as parent.
 * - auto:       `subsection` for documents with at least `autoSubsectionMinWords` words,
 *               `chapter` otherwise.
 */
export const CHUNKING_STRATEGIES = ["auto", "chapter", "subsection"] as const;
export type ChunkingStrategy = (typeof CHUNKING_STRATEGIES)[number];

export const chunkingConfigSchema = z
  .object({
    strategy: z.enum(CHUNKING_STRATEGIES).default("auto"),
    /** Sections longer than this many characters are split on sentence/line boundaries. */
    maxChunkChars: z.number().int().min(200).max(20_000).default(4000),
    /** Characters of trailing context repeated at the start of the next part of a split section. */
    chunkOverlapChars: z.number().int().min(0).default(400),
    autoSubsectionMinWords: z.number().int().min(1).default(2000),
  })
  .refine((config) => config.chunkOverlapChars < config.maxChunkChars, {
    message: "chunkOverlapChars must be smaller than maxChunkChars",
  });

export type ChunkingConfig = z.infer<typeof chunkingConfigSchema>;

/** Where in the document hierarchy a chunk comes from. */
export type SectionLevel = "document" | "chapter" | "subsection";

/** Input to the chunker. `documentId` is the database id of the owning document row. */
export interface ChunkableDocument {
  documentId: string;
  docId: string;
  title: string;
  team: Team;
  date: string;
  version: string;
  /** Markdown body with front matter already removed. */
  body: string;
}

export interface DocumentChunk {
  documentId: string;
  docId: string;
  title: string;
  team: Team;
  date: string;
  version: string;
  /** 0-based position within the document, in reading order. */
  chunkIndex: number;
  /** Heading text exactly as written, e.g. "3.1 Types of Employment". */
  sectionTitle: string;
  /** Heading hierarchy joined with " > ", e.g. "3. Employment Basics > 3.1 Types of Employment". */
  sectionPath: string;
  /** The enclosing `##` chapter for a subsection chunk; null for top-level chunks. */
  parentSection: string | null;
  /** Leading section number from the heading ("3.1"), or null when the heading has none. */
  sectionNumber: string | null;
  level: SectionLevel;
  /** 1-based part number when an oversized section was split; 1 otherwise. */
  part: number;
  partCount: number;
  /** Exact original Markdown, including the section heading (on part 1). */
  content: string;
}

export interface ChunkingResult {
  /** The strategy actually applied (`auto` resolved). */
  strategy: Exclude<ChunkingStrategy, "auto">;
  chunks: DocumentChunk[];
}
