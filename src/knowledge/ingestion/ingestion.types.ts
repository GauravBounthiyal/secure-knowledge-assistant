import type { Team } from "../../shared/teams.js";

/** Validated front matter. */
export interface DocumentMetadata {
  title: string;
  docId: string;
  team: Team;
  /** ISO calendar date, YYYY-MM-DD. */
  date: string;
  /** Dotted numeric version, kept as the original string ("1.0", not 1). */
  version: string;
  /** Any additional front matter fields (e.g. status, confidentiality), preserved verbatim. */
  extra: Record<string, string>;
}

export interface ParsedDocument {
  /** File name only (no directory), e.g. "hr_leave_policy_v2.md". */
  sourceFile: string;
  metadata: DocumentMetadata;
  /** The complete original front matter, all values as strings. */
  frontMatter: Record<string, string>;
  /** Markdown after the front matter block. */
  body: string;
  /** SHA-256 hex of the normalised file (front matter + body). */
  contentHash: string;
}

/** Thrown for a document that cannot be ingested. Messages never contain document text. */
export class DocumentValidationError extends Error {
  constructor(
    readonly file: string,
    readonly issues: string[],
  ) {
    super(`${file}: ${issues.join("; ")}`);
    this.name = "DocumentValidationError";
  }
}

export type IngestionOutcome = "added" | "updated" | "unchanged";

export interface IngestedDocumentResult {
  file: string;
  docId: string;
  version: string;
  outcome: IngestionOutcome;
  isCurrent: boolean;
  chunksCreated: number;
}

export interface RejectedFile {
  file: string;
  reasons: string[];
}

export interface IngestionSummary {
  /** Markdown files found in the directory, including blocked ones. */
  discovered: number;
  /** Files refused by the allow-list before being read. */
  blocked: RejectedFile[];
  validated: number;
  /** Files that failed validation, with reasons. */
  rejected: RejectedFile[];
  /** Files that validated but failed while being persisted (their transaction was rolled back). */
  failed: RejectedFile[];
  added: number;
  updated: number;
  unchanged: number;
  chunksCreated: number;
  warnings: string[];
  results: IngestedDocumentResult[];
}
