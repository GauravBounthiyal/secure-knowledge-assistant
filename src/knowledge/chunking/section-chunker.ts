import {
  chunkingConfigSchema,
  type ChunkableDocument,
  type ChunkingConfig,
  type ChunkingResult,
  type DocumentChunk,
  type SectionLevel,
} from "./chunking.types.js";

interface Heading {
  level: 1 | 2 | 3;
  text: string;
  line: number;
}

/** A contiguous run of lines that will become one chunk (before size-based splitting). */
interface Section {
  title: string;
  number: string | null;
  parent: string | null;
  path: string;
  level: SectionLevel;
  /** Inclusive start, exclusive end (line indexes). */
  start: number;
  end: number;
}

const HEADING_PATTERN = /^(#{1,3})[ \t]+(.+?)[ \t]*$/;
const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})/;
const SECTION_NUMBER_PATTERN = /^(\d+(?:\.\d+)*)\.?\s+\S/;
const PATH_SEPARATOR = " > ";

/**
 * Splits a Markdown document into hierarchical chunks.
 *
 * Pure and deterministic: the same input and config always give the same chunks.
 * Chunk content is an exact substring of the body (heading lines included); only
 * leading/trailing blank space is trimmed. Headings inside fenced code blocks are ignored.
 */
export function chunkDocument(
  document: ChunkableDocument,
  configInput: Partial<ChunkingConfig> = {},
): ChunkingResult {
  const config = chunkingConfigSchema.parse(configInput);
  const lines = document.body.split("\n");
  const headings = scanHeadings(lines);

  const wordCount = document.body.split(/\s+/).filter(Boolean).length;
  const strategy =
    config.strategy === "auto"
      ? wordCount >= config.autoSubsectionMinWords
        ? "subsection"
        : "chapter"
      : config.strategy;

  const sections = buildSections(document, lines, headings, strategy);

  const chunks: DocumentChunk[] = [];
  for (const section of sections) {
    const text = lines.slice(section.start, section.end).join("\n").trim();
    const parts = splitOversized(text, config.maxChunkChars, config.chunkOverlapChars);
    parts.forEach((content, index) => {
      chunks.push({
        documentId: document.documentId,
        docId: document.docId,
        title: document.title,
        team: document.team,
        date: document.date,
        version: document.version,
        chunkIndex: chunks.length,
        sectionTitle: section.title,
        sectionPath: section.path,
        parentSection: section.parent,
        sectionNumber: section.number,
        level: section.level,
        part: index + 1,
        partCount: parts.length,
        content,
      });
    });
  }

  return { strategy, chunks };
}

function scanHeadings(lines: string[]): Heading[] {
  const headings: Heading[] = [];
  let fence: string | null = null;

  lines.forEach((line, index) => {
    const fenceMatch = FENCE_PATTERN.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]?.[0] ?? "`";
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      return;
    }
    if (fence !== null) return;

    const match = HEADING_PATTERN.exec(line);
    if (!match) return;
    const text = (match[2] ?? "").replace(/[ \t]+#+$/, "").trim();
    if (text === "") return;
    headings.push({ level: (match[1] ?? "#").length as 1 | 2 | 3, text, line: index });
  });

  return headings;
}

function buildSections(
  document: ChunkableDocument,
  lines: string[],
  headings: Heading[],
  strategy: "chapter" | "subsection",
): Section[] {
  const headingLines = new Set(headings.map((heading) => heading.line));
  const hasBody = (start: number, end: number): boolean => {
    for (let i = start; i < end; i++) {
      if ((lines[i] ?? "").trim() !== "" && !headingLines.has(i)) return true;
    }
    return false;
  };

  const chapters = headings.filter((heading) => heading.level === 2);
  const title = headings.find((heading) => heading.level === 1)?.text ?? document.title;
  const sections: Section[] = [];
  const push = (section: Section): void => {
    // A heading with no content under it carries nothing to retrieve.
    if (hasBody(section.start, section.end)) sections.push(section);
  };

  const firstChapter = chapters[0];
  if (!firstChapter) {
    // No `##` headings: the whole body is one chunk.
    push({
      title,
      number: sectionNumber(title),
      parent: null,
      path: title,
      level: "document",
      start: 0,
      end: lines.length,
    });
    return sections;
  }

  // Text before the first `##` (the `#` title line and any introduction).
  push({
    title,
    number: sectionNumber(title),
    parent: null,
    path: title,
    level: "document",
    start: 0,
    end: firstChapter.line,
  });

  chapters.forEach((chapter, index) => {
    const chapterEnd = chapters[index + 1]?.line ?? lines.length;
    const subsections = headings.filter(
      (heading) => heading.level === 3 && heading.line > chapter.line && heading.line < chapterEnd,
    );
    const firstSubsection = subsections[0];

    if (strategy === "chapter" || !firstSubsection) {
      push({
        title: chapter.text,
        number: sectionNumber(chapter.text),
        parent: null,
        path: chapter.text,
        level: "chapter",
        start: chapter.line,
        end: chapterEnd,
      });
      return;
    }

    // Introduction between the `##` heading and its first `###`.
    push({
      title: chapter.text,
      number: sectionNumber(chapter.text),
      parent: null,
      path: chapter.text,
      level: "chapter",
      start: chapter.line,
      end: firstSubsection.line,
    });

    subsections.forEach((subsection, subIndex) => {
      push({
        title: subsection.text,
        number: sectionNumber(subsection.text),
        parent: chapter.text,
        path: `${chapter.text}${PATH_SEPARATOR}${subsection.text}`,
        level: "subsection",
        start: subsection.line,
        end: subsections[subIndex + 1]?.line ?? chapterEnd,
      });
    });
  });

  return sections;
}

function sectionNumber(heading: string): string | null {
  return SECTION_NUMBER_PATTERN.exec(heading)?.[1] ?? null;
}

/**
 * Splits text longer than `max` characters into parts of at most `max` characters
 * (after trimming), preferring line and sentence boundaries, with up to `overlap`
 * characters of trailing context repeated at the start of the next part.
 * Every part is an exact substring of the input.
 */
export function splitOversized(text: string, max: number, overlap: number): string[] {
  if (text.length <= max) return [text];

  const units = toUnits(text, max);
  const parts: string[] = [];
  let start = 0;

  while (start < units.length) {
    let end = start;
    let size = 0;
    // Always take at least one unit so progress is guaranteed.
    while (end < units.length && (end === start || size + (units[end]?.length ?? 0) <= max)) {
      size += units[end]?.length ?? 0;
      end++;
    }

    const part = units.slice(start, end).join("").trim();
    if (part !== "") parts.push(part);
    if (end >= units.length) break;

    // Step back to repeat up to `overlap` characters, but always advance past `start`.
    let next = end;
    let carried = 0;
    while (next - 1 > start && carried + (units[next - 1]?.length ?? 0) <= overlap) {
      next--;
      carried += units[next]?.length ?? 0;
    }
    start = next;
  }

  return parts;
}

/**
 * Breaks text into pieces that concatenate back to the original: first by line,
 * then (for lines over `max`) by sentence, then by word, and finally by fixed width.
 */
function toUnits(text: string, max: number): string[] {
  const units: string[] = [];
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    if (line.length <= max) {
      units.push(line);
      continue;
    }
    for (const sentence of line.split(/(?<=[.!?]["')\]]?\s+)(?=\S)/)) {
      if (sentence.length <= max) {
        units.push(sentence);
        continue;
      }
      for (const word of sentence.split(/(?<=\s)(?=\S)/)) {
        for (let offset = 0; offset < word.length; offset += max) {
          units.push(word.slice(offset, offset + max));
        }
      }
    }
  }
  return units;
}
