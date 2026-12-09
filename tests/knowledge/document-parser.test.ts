import { describe, expect, it } from "vitest";
import { parseDocument } from "../../src/knowledge/ingestion/document-parser.js";
import { DocumentValidationError } from "../../src/knowledge/ingestion/ingestion.types.js";
import { compareVersions } from "../../src/shared/version.js";

const frontMatter = (overrides: Record<string, string | null> = {}): string => {
  const fields: Record<string, string | null> = {
    title: "Leave Policy",
    doc_id: "hr-leave-policy",
    team: "hr",
    date: "2026-01-15",
    version: "2.0",
    status: "current",
    ...overrides,
  };
  const lines = Object.entries(fields)
    .filter(([, value]) => value !== null)
    .map(([key, value]) => `${key}: ${value}`);
  return `---\n${lines.join("\n")}\n---\n\n# Leave Policy\n\n## Annual Leave\n\nText.\n`;
};

function issuesFor(raw: string): string[] {
  try {
    parseDocument("doc.md", raw);
  } catch (error) {
    expect(error).toBeInstanceOf(DocumentValidationError);
    return (error as DocumentValidationError).issues;
  }
  throw new Error("expected parseDocument to throw");
}

describe("front matter parsing", () => {
  it("extracts metadata and keeps the body separate from front matter", () => {
    const doc = parseDocument("hr_leave_policy_v2.md", frontMatter());
    expect(doc.metadata).toEqual({
      title: "Leave Policy",
      docId: "hr-leave-policy",
      team: "hr",
      date: "2026-01-15",
      version: "2.0",
      extra: { status: "current" },
    });
    expect(doc.body.startsWith("\n# Leave Policy")).toBe(true);
    expect(doc.body).not.toContain("doc_id");
  });

  it('keeps version "1.0" as text instead of the YAML number 1', () => {
    expect(parseDocument("a.md", frontMatter({ version: "1.0" })).metadata.version).toBe("1.0");
  });

  it("preserves the original front matter, including extra fields", () => {
    const doc = parseDocument("a.md", frontMatter({ confidentiality: "HR only" }));
    expect(doc.frontMatter).toMatchObject({
      doc_id: "hr-leave-policy",
      status: "current",
      confidentiality: "HR only",
    });
    expect(doc.metadata.extra).toEqual({ status: "current", confidentiality: "HR only" });
  });

  it("handles CRLF line endings and a BOM identically to LF", () => {
    const lf = parseDocument("a.md", frontMatter());
    const crlf = parseDocument("a.md", "\uFEFF" + frontMatter().replace(/\n/g, "\r\n"));
    expect(crlf.contentHash).toBe(lf.contentHash);
    expect(crlf.body).toBe(lf.body);
  });
});

describe("content hash", () => {
  it("is stable for identical content and changes when the body or metadata changes", () => {
    const base = parseDocument("a.md", frontMatter()).contentHash;
    expect(parseDocument("b.md", frontMatter()).contentHash).toBe(base);
    expect(parseDocument("a.md", frontMatter() + "One more line.\n").contentHash).not.toBe(base);
    expect(parseDocument("a.md", frontMatter({ date: "2026-02-01" })).contentHash).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("missing required fields", () => {
  it.each(["title", "doc_id", "team", "date", "version"])("rejects a missing %s", (field) => {
    expect(issuesFor(frontMatter({ [field]: null }))).toContain(`${field} is required`);
  });

  it("reports every problem at once", () => {
    const issues = issuesFor(frontMatter({ title: null, team: null }));
    expect(issues).toEqual(expect.arrayContaining(["title is required", "team is required"]));
  });

  it("rejects a file with no front matter", () => {
    expect(issuesFor("# Just a heading\n\nText\n")[0]).toMatch(/missing front matter/);
  });

  it("rejects an unterminated front matter block", () => {
    expect(issuesFor("---\ntitle: A\n\n# Heading\n")[0]).toMatch(/missing front matter/);
  });

  it("rejects front matter that is not valid YAML or not a mapping", () => {
    expect(issuesFor("---\ntitle: [unclosed\n---\n\nBody\n")).toEqual(["front matter is not valid YAML"]);
    expect(issuesFor("---\n- a\n- b\n---\n\nBody\n")).toEqual(["front matter must be a key/value mapping"]);
  });

  it("rejects a document with no content after the front matter", () => {
    expect(issuesFor(frontMatter().split("# Leave Policy")[0] ?? "")[0]).toMatch(/no content/);
  });
});

describe("invalid metadata", () => {
  it.each([
    ["date", "2026-02-30", /not a real calendar date/],
    ["date", "15/01/2026", /YYYY-MM-DD/],
    ["version", "v2", /dotted numbers/],
    ["version", "2.0-beta", /dotted numbers/],
    ["doc_id", "HR Leave Policy", /doc_id/],
    ["title", "   ", /title/],
  ])("rejects %s = %j", (field, value, pattern) => {
    expect(issuesFor(frontMatter({ [field]: value })).join("\n")).toMatch(pattern);
  });
});

describe("team validation", () => {
  it.each(["hr", "finance", "all"])("accepts %s", (team) => {
    expect(parseDocument("a.md", frontMatter({ team })).metadata.team).toBe(team);
  });

  it.each(["engineering", "HR", "Finance", "everyone", ""])("rejects %j", (team) => {
    expect(issuesFor(frontMatter({ team })).join("\n")).toMatch(/team/);
  });

  it("does not leak document text in validation messages", () => {
    const issues = issuesFor(frontMatter({ team: "secret-team-name" }));
    expect(issues.join("\n")).not.toContain("secret-team-name");
  });
});

describe("compareVersions", () => {
  it("compares numerically per segment", () => {
    expect(compareVersions("2.0", "1.0")).toBeGreaterThan(0);
    expect(compareVersions("1.10", "1.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0", "1")).toBe(0);
    expect(compareVersions("3.1", "3.10")).toBeLessThan(0);
  });
});
