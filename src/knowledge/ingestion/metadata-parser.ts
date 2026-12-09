import { parse } from "yaml";
import { z } from "zod";
import { VERSION_PATTERN } from "../../shared/version.js";
import { TEAMS } from "../../shared/teams.js";
import { DocumentValidationError, type DocumentMetadata } from "./ingestion.types.js";

const requiredString = (name: string) =>
  z.string({
    error: (issue) => (issue.input === undefined ? `${name} is required` : `${name} must be text`),
  });

function isRealCalendarDate(value: string): boolean {
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

const metadataSchema = z
  .object({
    title: requiredString("title").trim().min(1, "title must not be empty").max(300),
    doc_id: requiredString("doc_id")
      .trim()
      .regex(/^[a-z0-9][a-z0-9._-]{0,99}$/, "doc_id must be lowercase letters, digits, '.', '_' or '-'"),
    team: requiredString("team").pipe(
      z.enum(TEAMS, { error: `team must be one of: ${TEAMS.join(", ")}` }),
    ),
    date: requiredString("date")
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be formatted YYYY-MM-DD")
      .refine(isRealCalendarDate, "date is not a real calendar date"),
    version: requiredString("version")
      .trim()
      .regex(VERSION_PATTERN, "version must be dotted numbers such as 1.0 or 2.1"),
  })
  // Extra front matter fields are allowed, but only as plain text.
  .catchall(z.string());

/**
 * Parses a YAML front matter block and validates the required fields.
 *
 * Uses the YAML "failsafe" schema so every scalar stays a string: `version: 1.0`
 * remains "1.0" (not the number 1) and `date: 2026-01-05` is not turned into a Date.
 */
export function parseMetadata(
  file: string,
  yamlText: string,
): { metadata: DocumentMetadata; frontMatter: Record<string, string> } {
  let raw: unknown;
  try {
    raw = parse(yamlText, { schema: "failsafe" });
  } catch {
    throw new DocumentValidationError(file, ["front matter is not valid YAML"]);
  }

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DocumentValidationError(file, ["front matter must be a key/value mapping"]);
  }

  const result = metadataSchema.safeParse(raw);
  if (!result.success) {
    throw new DocumentValidationError(
      file,
      result.error.issues.map((issue) => {
        const field = issue.path.join(".");
        // Required-field messages already name the field.
        return field && !issue.message.startsWith(field) ? `${field}: ${issue.message}` : issue.message;
      }),
    );
  }

  const { title, doc_id, team, date, version, ...extra } = result.data;
  return {
    metadata: { title, docId: doc_id, team, date, version, extra },
    frontMatter: { ...(raw as Record<string, string>) },
  };
}
