import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  discoverDocumentFiles,
  isDeniedFileName,
} from "../../src/knowledge/ingestion/file-discovery.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ska-discovery-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const names = (paths: string[]): string[] => paths.map((p) => basename(p));

describe("ingestion allow-list", () => {
  it("never ingests test_questions_all.md and reports it as blocked", async () => {
    writeFileSync(join(dir, "hr_policy.md"), "x");
    writeFileSync(join(dir, "test_questions_all.md"), "answer key");

    const { allowed, blocked } = await discoverDocumentFiles(dir);
    expect(names(allowed)).toEqual(["hr_policy.md"]);
    expect(blocked.map((b) => b.file)).toEqual(["test_questions_all.md"]);
  });

  it("blocks answer-key style names regardless of case", () => {
    for (const name of [
      "test_questions_all.md",
      "TEST_QUESTIONS_ALL.MD",
      "Test-Questions.md",
      "answer_key.md",
      "answers.md",
      "evaluation_notes.md",
      "assessment.md",
    ]) {
      expect(isDeniedFileName(name), name).toBe(true);
    }
    for (const name of ["hr_leave_policy_v2.md", "employee_handbook.md", "finance_expense_policy.md"]) {
      expect(isDeniedFileName(name), name).toBe(false);
    }
  });

  it("ignores non-Markdown files and dotfiles silently", async () => {
    writeFileSync(join(dir, ".gitkeep"), "");
    writeFileSync(join(dir, "notes.txt"), "x");
    writeFileSync(join(dir, "doc.md"), "x");
    const { allowed, blocked } = await discoverDocumentFiles(dir);
    expect(names(allowed)).toEqual(["doc.md"]);
    expect(blocked).toEqual([]);
  });

  it("does not recurse into subdirectories", async () => {
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "hidden.md"), "x");
    writeFileSync(join(dir, "top.md"), "x");
    expect(names((await discoverDocumentFiles(dir)).allowed)).toEqual(["top.md"]);
  });

  it("refuses symlinks, including ones that point outside the directory", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ska-outside-"));
    try {
      writeFileSync(join(outside, "secret.md"), "outside");
      symlinkSync(join(outside, "secret.md"), join(dir, "link.md"));
      const { allowed, blocked } = await discoverDocumentFiles(dir);
      expect(allowed).toEqual([]);
      expect(blocked.map((b) => b.file)).toEqual(["link.md"]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses unsafe file names", async () => {
    writeFileSync(join(dir, "my doc.md"), "x");
    const { allowed, blocked } = await discoverDocumentFiles(dir);
    expect(allowed).toEqual([]);
    expect(blocked[0]?.reasons[0]).toMatch(/unsafe file name/);
  });

  it("lists files in a stable, sorted order", async () => {
    for (const name of ["b.md", "c.md", "a.md"]) writeFileSync(join(dir, name), "x");
    expect(names((await discoverDocumentFiles(dir)).allowed)).toEqual(["a.md", "b.md", "c.md"]);
  });
});
