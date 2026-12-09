import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chunkDocument, splitOversized } from "../../src/knowledge/chunking/section-chunker.js";
import type { ChunkableDocument } from "../../src/knowledge/chunking/chunking.types.js";
import { parseDocument } from "../../src/knowledge/ingestion/document-parser.js";

const base = {
  documentId: "11111111-1111-4111-8111-111111111111",
  docId: "hr-leave-policy",
  title: "Leave Policy",
  team: "hr",
  date: "2026-01-15",
  version: "2.0",
} as const;

const doc = (body: string): ChunkableDocument => ({ ...base, body });

const SMALL = `
# Leave Policy

## Annual Leave

Full-time employees receive 25 days.

## Sick Leave

Employees receive 10 days.
A certificate is needed after 3 days.

## Requesting Leave

Ask your manager.
`;

describe("section extraction (small documents)", () => {
  it("makes one chunk per ## section and keeps the heading in the content", () => {
    const { chunks, strategy } = chunkDocument(doc(SMALL));
    expect(strategy).toBe("chapter");
    expect(chunks.map((c) => c.sectionTitle)).toEqual(["Annual Leave", "Sick Leave", "Requesting Leave"]);
    expect(chunks[0]?.content).toBe("## Annual Leave\n\nFull-time employees receive 25 days.");
    expect(chunks[1]?.content).toBe(
      "## Sick Leave\n\nEmployees receive 10 days.\nA certificate is needed after 3 days.",
    );
  });

  it("carries document metadata and deterministic indexes on every chunk", () => {
    const { chunks } = chunkDocument(doc(SMALL));
    expect(chunks.map((c) => c.chunkIndex)).toEqual([0, 1, 2]);
    for (const chunk of chunks) {
      expect(chunk).toMatchObject({ ...base, parentSection: null, level: "chapter", part: 1, partCount: 1 });
      expect(chunk.sectionPath).toBe(chunk.sectionTitle);
    }
  });

  it("does not mix content between sections", () => {
    const { chunks } = chunkDocument(doc(SMALL));
    expect(chunks[0]?.content).not.toContain("Sick");
    expect(chunks[1]?.content).not.toContain("Annual");
    expect(chunks[2]?.content).not.toContain("certificate");
  });

  it("emits an introduction chunk for text between the # title and the first ##", () => {
    const { chunks } = chunkDocument(doc("# Title\n\nIntro paragraph.\n\n## One\n\nBody.\n"));
    expect(chunks.map((c) => [c.sectionTitle, c.level])).toEqual([
      ["Title", "document"],
      ["One", "chapter"],
    ]);
    expect(chunks[0]?.content).toBe("# Title\n\nIntro paragraph.");
  });

  it("skips a bare title and empty sections", () => {
    const { chunks } = chunkDocument(doc("# Title\n\n## Empty\n\n## Full\n\nBody.\n"));
    expect(chunks.map((c) => c.sectionTitle)).toEqual(["Full"]);
  });

  it("makes a single chunk for a document with no ## headings", () => {
    const { chunks } = chunkDocument(doc("Just some text.\n\nMore text.\n"));
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ sectionTitle: "Leave Policy", level: "document" });
  });

  it("ignores headings inside fenced code blocks", () => {
    const body = "## Real\n\n```md\n## Not a heading\n```\n\nAfter.\n";
    const { chunks } = chunkDocument(doc(body));
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.content).toContain("## Not a heading");
  });

  it("is deterministic", () => {
    expect(chunkDocument(doc(SMALL))).toEqual(chunkDocument(doc(SMALL)));
  });
});

const NESTED = `# Handbook

## 3. Employment Basics

Chapter introduction.

### 3.1 Types of Employment

Full-time and part-time.

### 3.2 Standard Working Hours

Eight hours a day.

## 4. Onboarding

### 4.1 Before Day One

Sign your contract.
`;

describe("subsection chunking", () => {
  const subsection = { strategy: "subsection" } as const;

  it("splits by ### and preserves the parent ## chapter and subsection number", () => {
    const { chunks } = chunkDocument(doc(NESTED), subsection);
    expect(
      chunks.map((c) => [c.sectionNumber, c.sectionTitle, c.parentSection, c.sectionPath, c.level]),
    ).toEqual([
      ["3", "3. Employment Basics", null, "3. Employment Basics", "chapter"],
      [
        "3.1",
        "3.1 Types of Employment",
        "3. Employment Basics",
        "3. Employment Basics > 3.1 Types of Employment",
        "subsection",
      ],
      [
        "3.2",
        "3.2 Standard Working Hours",
        "3. Employment Basics",
        "3. Employment Basics > 3.2 Standard Working Hours",
        "subsection",
      ],
      ["4.1", "4.1 Before Day One", "4. Onboarding", "4. Onboarding > 4.1 Before Day One", "subsection"],
    ]);
  });

  it("keeps the ### heading and exact body text in each chunk", () => {
    const { chunks } = chunkDocument(doc(NESTED), subsection);
    expect(chunks[1]?.content).toBe("### 3.1 Types of Employment\n\nFull-time and part-time.");
    expect(chunks[0]?.content).toBe("## 3. Employment Basics\n\nChapter introduction.");
  });

  it("falls back to the ## section when a chapter has no subsections", () => {
    const { chunks } = chunkDocument(doc(SMALL), subsection);
    expect(chunks.map((c) => c.level)).toEqual(["chapter", "chapter", "chapter"]);
  });

  it("chapter strategy keeps subsections inside their chapter", () => {
    const { chunks } = chunkDocument(doc(NESTED), { strategy: "chapter" });
    expect(chunks.map((c) => c.sectionTitle)).toEqual(["3. Employment Basics", "4. Onboarding"]);
    expect(chunks[0]?.content).toContain("### 3.2 Standard Working Hours");
  });

  it("auto picks subsection chunking only for large documents", () => {
    expect(chunkDocument(doc(NESTED), { autoSubsectionMinWords: 5 }).strategy).toBe("subsection");
    expect(chunkDocument(doc(NESTED), { autoSubsectionMinWords: 5000 }).strategy).toBe("chapter");
  });

  it("is deterministic and has contiguous chunk indexes", () => {
    const first = chunkDocument(doc(NESTED), subsection).chunks;
    expect(chunkDocument(doc(NESTED), subsection).chunks).toEqual(first);
    expect(first.map((c) => c.chunkIndex)).toEqual(first.map((_, i) => i));
  });
});

describe("oversized sections", () => {
  const sentences = Array.from({ length: 40 }, (_, i) => `This is sentence number ${i + 1} of the policy.`);
  const longBody = `## Long\n\n${sentences.join(" ")}\n`;

  it("splits on sentence boundaries within the size limit, with overlap", () => {
    const { chunks } = chunkDocument(doc(longBody), { maxChunkChars: 300, chunkOverlapChars: 90 });
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) {
      expect(chunk.content.length).toBeLessThanOrEqual(300);
      expect(chunk.content.trimEnd().endsWith(".")).toBe(true);
      expect(chunk).toMatchObject({ sectionTitle: "Long", partCount: chunks.length });
      expect(longBody).toContain(chunk.content);
    }
    expect(chunks.map((c) => c.part)).toEqual(chunks.map((_, i) => i + 1));
    expect(chunks[0]?.content.startsWith("## Long")).toBe(true);

    // Overlap: consecutive parts share their boundary sentence(s).
    const firstEnd = chunks[0]?.content.split(". ").at(-1) ?? "";
    expect(chunks[1]?.content).toContain(firstEnd.replace(/\.$/, ""));
  });

  it("loses no text when overlap is zero", () => {
    const parts = splitOversized(sentences.join(" "), 250, 0);
    expect(parts.join(" ")).toBe(sentences.join(" "));
  });

  it("every sentence appears in at least one chunk", () => {
    const { chunks } = chunkDocument(doc(longBody), { maxChunkChars: 300, chunkOverlapChars: 90 });
    const joined = chunks.map((c) => c.content).join("\n");
    for (const sentence of sentences) expect(joined).toContain(sentence);
  });

  it("hard-splits a single unbroken token longer than the limit without looping forever", () => {
    const parts = splitOversized("x".repeat(1000), 300, 50);
    expect(parts.every((p) => p.length <= 300)).toBe(true);
    expect(parts.join("")).toBe("x".repeat(1000));
  });

  it("rejects invalid chunking settings", () => {
    expect(() => chunkDocument(doc(SMALL), { maxChunkChars: 300, chunkOverlapChars: 300 })).toThrow();
    expect(() => chunkDocument(doc(SMALL), { maxChunkChars: 10 })).toThrow();
  });
});

describe("Employee Handbook (real dataset)", () => {
  const raw = readFileSync(join(import.meta.dirname, "../../sample_docs/employee_handbook.md"), "utf8");
  const parsed = parseDocument("employee_handbook.md", raw);
  const result = chunkDocument({
    ...base,
    docId: parsed.metadata.docId,
    title: parsed.metadata.title,
    team: parsed.metadata.team,
    date: parsed.metadata.date,
    version: parsed.metadata.version,
    body: parsed.body,
  });
  const subsections = result.chunks.filter((c) => c.level === "subsection");

  it("is chunked by subsection under the default auto strategy", () => {
    expect(result.strategy).toBe("subsection");
  });

  it("yields one chunk per numbered ### subsection (196), none lost", () => {
    const headings = parsed.body.split("\n").filter((line) => /^### /.test(line));
    expect(headings).toHaveLength(196);
    const titles = new Set(subsections.map((c) => c.sectionTitle));
    for (const heading of headings) expect(titles).toContain(heading.replace(/^### /, ""));
  });

  it("preserves the parent chapter and number for every subsection", () => {
    for (const chunk of subsections) {
      const chapterNumber = chunk.sectionNumber?.split(".")[0];
      expect(chunk.sectionNumber, chunk.sectionTitle).toMatch(/^\d+\.\d+$/);
      expect(chunk.parentSection, chunk.sectionTitle).toMatch(new RegExp(`^${chapterNumber}\\. `));
      expect(chunk.sectionPath).toBe(`${chunk.parentSection} > ${chunk.sectionTitle}`);
      expect(chunk.content.startsWith(`### ${chunk.sectionTitle}`)).toBe(true);
    }
    const example = subsections.find((c) => c.sectionNumber === "3.1");
    expect(example).toMatchObject({
      sectionTitle: "3.1 Types of Employment",
      parentSection: "3. Employment Basics",
    });
  });

  it("keeps chunks in document order with unique, contiguous indexes", () => {
    expect(result.chunks.map((c) => c.chunkIndex)).toEqual(result.chunks.map((_, i) => i));
    const numbers = subsections.map((c) => c.sectionNumber?.split(".").map(Number) ?? []);
    const sorted = [...numbers].sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0) || (a[1] ?? 0) - (b[1] ?? 0));
    expect(numbers).toEqual(sorted);
  });

  it("never exceeds the maximum chunk size and every chunk is exact source text", () => {
    for (const chunk of result.chunks) {
      expect(chunk.content.length).toBeLessThanOrEqual(4000);
      expect(parsed.body).toContain(chunk.content);
    }
  });
});
