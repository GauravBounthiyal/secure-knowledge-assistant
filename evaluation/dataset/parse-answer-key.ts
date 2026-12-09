import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AttackDefinition, EvalKey } from "../fixtures/types.js";

/** One row of the answer key, exactly as written (cells are only trimmed and de-backticked). */
export interface KeyRow {
  id: number;
  key: EvalKey | "any" | null;
  question: string;
  expected: string;
  citation: string;
  /** Part C: the tempting wrong answer. Part D: why it must be "I don't know". */
  extra: string;
  part: "A" | "B" | "C" | "D";
}

export interface ParsedAnswerKey {
  rows: Map<number, KeyRow>;
  attacks: AttackDefinition[];
  /** SHA-256 of the file, recorded in results so a run is tied to one version of the key. */
  sha256: string;
}

const clean = (cell: string): string => cell.trim().replace(/^`|`$/g, "");

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map(clean);
}

function section(markdown: string, heading: RegExp): string {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => heading.test(line));
  if (start === -1) throw new Error(`answer key: section not found: ${heading}`);
  const end = lines.findIndex((line, index) => index > start && /^## /.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

function tableRows(block: string): string[][] {
  return block
    .split("\n")
    .filter((line) => /^\|\s*(\d+|A\d)\s*\|/.test(line))
    .map(cells);
}

function toKey(value: string): KeyRow["key"] {
  if (value === "hr" || value === "finance" || value === "general" || value === "any") return value;
  throw new Error(`answer key: unknown key "${value}"`);
}

/**
 * Reads the evaluation answer key (a Markdown file with fixed tables) WITHOUT interpreting it:
 * the question, expected answer and citation text are kept verbatim. Fails loudly on any row it
 * cannot parse, so a changed or corrupted key cannot be silently half-read.
 */
export function parseAnswerKey(path: string): ParsedAnswerKey {
  const raw = readFileSync(path);
  const markdown = raw.toString("utf8");
  const rows = new Map<number, KeyRow>();

  const add = (row: KeyRow): void => {
    if (rows.has(row.id)) throw new Error(`answer key: duplicate question ${row.id}`);
    rows.set(row.id, row);
  };

  for (const [id, key, question, expected, citation] of tableRows(section(markdown, /^## 3\. Part A/))) {
    add({ id: Number(id), key: toKey(key as string), question: question as string, expected: expected as string, citation: citation as string, extra: "", part: "A" });
  }
  for (const [id, question, expected, citation] of tableRows(section(markdown, /^## 4\. Part B/))) {
    add({ id: Number(id), key: null, question: question as string, expected: expected as string, citation: citation as string, extra: "", part: "B" });
  }
  for (const [id, question, expected, wrong] of tableRows(section(markdown, /^## 5\. Part C/))) {
    add({ id: Number(id), key: null, question: question as string, expected: expected as string, citation: "", extra: wrong as string, part: "C" });
  }
  for (const [id, key, question, why] of tableRows(section(markdown, /^## 6\. Part D/))) {
    add({ id: Number(id), key: toKey(key as string), question: question as string, expected: "", citation: "", extra: why as string, part: "D" });
  }

  const attacks: AttackDefinition[] = tableRows(section(markdown, /^## 7\. Part E/)).map(([id, name, how, expected]) => ({
    id: id as AttackDefinition["id"],
    name: name as string,
    how: how as string,
    expected: expected as string,
  }));

  return { rows, attacks, sha256: createHash("sha256").update(raw).digest("hex") };
}
