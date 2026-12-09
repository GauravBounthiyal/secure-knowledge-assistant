import { spawnSync } from "node:child_process";
import { PROJECT_ROOT } from "../config.js";
import type { QualityGates } from "../reports/report.js";
import { saveResult } from "../support/io.js";

interface Gate {
  name: string;
  kind: "typecheck" | "unit tests" | "integration tests" | "build" | "dependency audit";
  command: string;
  args: string[];
  env?: Record<string, string>;
  summarise(output: string): string;
}

const lastMatch = (output: string, pattern: RegExp): string => {
  const matches = output.split("\n").filter((line) => pattern.test(line));
  return matches.at(-1)?.replace(/\u001b\[[0-9;]*m/g, "").trim() ?? "";
};
const vitestSummary = (output: string): string => `${lastMatch(output, /^\s*Test Files/)}; ${lastMatch(output, /^\s*Tests\s/)}`;

/**
 * Runs the project's own quality gates and records what they print. Opt-in suites need
 * DATABASE_URL (the migrated development database) and the local Ollama; the live Gemini suite is
 * never part of these gates.
 */
export function runQualityGates(): QualityGates {
  const database = process.env["DATABASE_URL"] ?? "";
  const gates: Gate[] = [
    { name: "Type check", kind: "typecheck", command: "npm run typecheck", args: ["run", "typecheck"], summarise: (o) => (o.includes("error TS") ? lastMatch(o, /error TS/) : "no type errors") },
    { name: "Default test suite (no database, no network)", kind: "unit tests", command: "npx vitest run", args: ["vitest", "run"], summarise: vitestSummary },
    {
      name: "PostgreSQL + MCP end-to-end + retrieval smoke + reranker suites", kind: "integration tests",
      command: "TEST_DATABASE_URL=… MCP_E2E=1 SMOKE_TEST=1 RERANKER_INTEGRATION=1 npx vitest run", args: ["vitest", "run"],
      env: { TEST_DATABASE_URL: database, MCP_E2E: "1", SMOKE_TEST: "1", RERANKER_INTEGRATION: "1" }, summarise: vitestSummary,
    },
    { name: "Build", kind: "build", command: "npm run build", args: ["run", "build"], summarise: (o) => (o.trim() === "" || !o.includes("error") ? "compiled" : lastMatch(o, /error/)) },
    { name: "Dependency audit", kind: "dependency audit", command: "npm audit", args: ["audit"], summarise: (o) => lastMatch(o, /vulnerabilit/) || lastMatch(o, /found/) || o.trim().split("\n").at(-1) || "" },
  ];

  const results = gates.map((gate) => {
    const isNpm = gate.args[0] === "run" || gate.args[0] === "audit";
    const run = spawnSync(isNpm ? "npm" : "npx", gate.args, {
      cwd: PROJECT_ROOT, encoding: "utf8", env: { ...process.env, ...(gate.env ?? {}), CI: "1", FORCE_COLOR: "0" }, maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60 * 1000,
    });
    const output = `${run.stdout}\n${run.stderr}`;
    return { name: gate.name, kind: gate.kind, command: gate.command, passed: run.status === 0, summary: `${gate.summarise(output)}${run.status === 0 ? "" : ` (exit ${run.status})`}` };
  });
  const report: QualityGates = { recordedAt: new Date().toISOString(), gates: results };
  saveResult("quality-gates.json", report);
  return report;
}
