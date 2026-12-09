/**
 * Public identifier of a section inside one document, used in citations and accepted by
 * `get_document_section`.
 *
 *   numbered heading  -> its section number, e.g. "19.3"   (from "### 19.3 Response Commitments")
 *   unnumbered        -> a slug of the heading, e.g. "annual-leave"  (from "## Annual Leave")
 *
 * This is the only place the identity is defined, so a citation always round-trips into a
 * lookup. It is derived from stored data (nothing new is persisted).
 */

/** "Annual Leave & Carry-over" -> "annual-leave-carry-over". Never empty. */
export function slugify(text: string): string {
  const slug = text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "section" : slug;
}

const SECTION_NUMBER = /^\d+(?:\.\d+)*\.?$/;

export function sectionIdOf(chunk: { sectionNumber?: unknown; sectionTitle: string }): string {
  const number = typeof chunk.sectionNumber === "string" ? chunk.sectionNumber.trim() : "";
  return number !== "" ? number.replace(/\.$/, "") : slugify(chunk.sectionTitle);
}

/**
 * Turns a caller-supplied section id into the canonical form, leniently:
 * "19.3" and "19.3." -> "19.3"; "Annual Leave" and "annual-leave" -> "annual-leave".
 */
export function normalizeSectionId(input: string): string {
  const trimmed = input.trim();
  return SECTION_NUMBER.test(trimmed) ? trimmed.replace(/\.$/, "") : slugify(trimmed);
}
