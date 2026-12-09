import { createHash } from "node:crypto";
import { parseMetadata } from "./metadata-parser.js";
import { DocumentValidationError, type ParsedDocument } from "./ingestion.types.js";

const FRONT_MATTER_PATTERN = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/;

/** Strips a BOM and unifies line endings so hashes and chunks are platform independent. */
export function normalizeText(raw: string): string {
  return raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

/**
 * Parses one Markdown file: front matter (validated) + body + content hash.
 * Throws DocumentValidationError for any problem; error messages never include document text.
 */
export function parseDocument(sourceFile: string, rawContent: string): ParsedDocument {
  const text = normalizeText(rawContent);

  const match = FRONT_MATTER_PATTERN.exec(text);
  if (!match) {
    throw new DocumentValidationError(sourceFile, [
      "missing front matter (the file must start with a --- delimited YAML block)",
    ]);
  }

  const { metadata, frontMatter } = parseMetadata(sourceFile, match[1] ?? "");

  const body = text.slice(match[0].length);
  if (body.trim() === "") {
    throw new DocumentValidationError(sourceFile, ["document has no content after the front matter"]);
  }

  return {
    sourceFile,
    metadata,
    frontMatter,
    body,
    contentHash: createHash("sha256").update(text, "utf8").digest("hex"),
  };
}
