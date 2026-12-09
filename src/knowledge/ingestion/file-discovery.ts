import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { RejectedFile } from "./ingestion.types.js";

/**
 * Ingestion allow-list. A file is read only if ALL of these hold:
 *  - it sits directly in the configured directory (no recursion)
 *  - it is a regular file (symlinks are refused) that resolves inside the directory
 *  - its name is a plain `*.md` name (no spaces, separators or leading dots)
 *  - its name does not look like an evaluation artefact (see DENIED_NAME_PATTERNS)
 */
const SAFE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;

/**
 * Evaluation answer keys and assessment material must never become knowledge.
 * Matched against the lower-cased file name. `test_questions_all.md` is covered explicitly.
 */
export const DENIED_FILE_NAMES: ReadonlySet<string> = new Set(["test_questions_all.md"]);
const DENIED_NAME_PATTERNS: readonly RegExp[] = [
  /test[_-]?questions/,
  /answer[_-]?key/,
  /\banswers?\b/,
  /evaluation/,
  /assessment/,
];

export interface DiscoveredFiles {
  /** Absolute paths of files that passed the allow-list, sorted by name. */
  allowed: string[];
  /** Markdown files that were refused, with the reason. */
  blocked: RejectedFile[];
}

export function isDeniedFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return DENIED_FILE_NAMES.has(lower) || DENIED_NAME_PATTERNS.some((pattern) => pattern.test(lower));
}

/**
 * Lists ingestible Markdown files in `rootDir`. `rootDir` must come from trusted
 * configuration, never from request input. Non-Markdown files and dotfiles
 * (e.g. .gitkeep) are ignored silently; refused Markdown files are reported.
 */
export async function discoverDocumentFiles(rootDir: string): Promise<DiscoveredFiles> {
  const root = await realpath(rootDir);
  const entries = (await readdir(root, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  const allowed: string[] = [];
  const blocked: RejectedFile[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".") || !entry.name.toLowerCase().endsWith(".md")) continue;

    const block = (reason: string): void => {
      blocked.push({ file: entry.name, reasons: [reason] });
    };

    if (isDeniedFileName(entry.name)) {
      block("blocked by allow-list: evaluation/answer-key files are never ingested");
      continue;
    }
    if (!SAFE_NAME_PATTERN.test(entry.name)) {
      block("blocked by allow-list: unsafe file name");
      continue;
    }

    const fullPath = join(root, entry.name);
    const stats = await lstat(fullPath);
    if (!stats.isFile()) {
      block("blocked by allow-list: not a regular file (symlinks and directories are refused)");
      continue;
    }
    if ((await realpath(fullPath)) !== fullPath) {
      block("blocked by allow-list: resolves outside the documents directory");
      continue;
    }

    allowed.push(fullPath);
  }

  return { allowed, blocked };
}
