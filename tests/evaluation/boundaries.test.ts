import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Evaluation code and data stay separate from production paths: production never imports or
 * names the evaluation module or its answer key, and offline evaluation never reaches the live
 * model provider.
 */
const root = join(import.meta.dirname, "../..");
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "results" || name === "node_modules" ? [] : files(path);
    return path.endsWith(".ts") ? [path] : [];
  });
const code = (file: string): string => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("evaluation boundaries", () => {
  it("production code never imports from the evaluation module, and only the ingestion deny-list names the answer key file", () => {
    const imports = files(join(root, "src")).filter((f) => /(from|import\()\s*["'][^"']*evaluation\//.test(code(f))).map((f) => relative(root, f));
    expect(imports).toEqual([]);
    // The one allowed mention is a DENY-list entry (ingestion refuses that file name; see
    // dataset.test.ts). It holds no answers and grants nothing.
    const naming = files(join(root, "src")).filter((f) => /test_questions|answer[_ -]?key/i.test(code(f))).map((f) => relative(root, f));
    expect(naming).toEqual(["src/knowledge/ingestion/file-discovery.ts"]);
  });

  it("only the live agent runner can create the live LLM provider, and only through a dynamic import", () => {
    const evaluation = files(join(root, "evaluation"));
    const staticImports = evaluation.filter((f) => /from ["'][^"']*(llm\.factory|providers\/gemini|@google\/genai|create-answer-generator)/.test(code(f))).map((f) => relative(root, f));
    expect(staticImports).toEqual([]);
    const dynamic = evaluation.filter((f) => /import\(["'][^"']*llm\.factory/.test(code(f))).map((f) => relative(root, f));
    expect(dynamic).toEqual(["evaluation/runners/agent.runner.ts"]);
    // ... and that import sits in the live branch, after the offline branch.
    const agent = code(join(root, "evaluation/runners/agent.runner.ts"));
    expect(agent.indexOf('options.mode === "mock"')).toBeLessThan(agent.indexOf("llm.factory"));
  });

  it("never passes expected answers, facts or fixtures to the application or to a model", () => {
    const supportAndRunners = files(join(root, "evaluation/support")).concat(files(join(root, "evaluation/runners")));
    for (const file of supportAndRunners) {
      const text = code(file);
      // The mock model and the server entry must not import fixtures at all.
      if (/mock-llm|serve\.ts$/.test(file)) expect(text, relative(root, file)).not.toMatch(/fixtures\/|requiredFacts|expectedAnswer/);
    }
    // The only fields sent to /ask are the question.
    const agent = code(join(root, "evaluation/runners/agent.runner.ts"));
    expect(agent).toMatch(/payload: \{ question: testCase\.question \}/);
  });
});
