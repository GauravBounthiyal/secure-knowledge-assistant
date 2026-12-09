import { loadEvaluationConfig, runMetadata, RESULT_FILES, type RunMetadata } from "../config.js";
import { EXPECTED_SOURCES, KEY_SOURCE_TITLES, loadEvaluationCases } from "../fixtures/evaluation-cases.js";
import { EVAL_KEYS, type EvalKey } from "../fixtures/types.js";
import { saveResult } from "../support/io.js";
import { createRuntime, type EvalRuntime } from "../support/runtime.js";
import { ChildServer, callTool, connectHttp, connectStdio } from "../support/transports.js";

interface Listed { documentId: string; title: string; version: string; date: string }

export interface SourceCheck {
  key: EvalKey;
  expectedCount: number;
  expectedFromAnswerKey: string;
  transports: Record<"direct" | "mcp-http" | "mcp-stdio", { count: number; documentIds: string[]; matchesExpected: boolean; error?: string }>;
  titles: Record<string, string>;
  /** The three transports returned byte-identical lists (same order). */
  identicalAcrossTransports: boolean;
  passed: boolean;
}

export interface SourcesResult {
  meta: RunMetadata;
  keys: SourceCheck[];
  versioning: {
    leavePolicyListedOnce: boolean;
    leavePolicyVersion: string | null;
    v1Listed: boolean;
    searchReturnsOnlyCurrentVersion: boolean;
    sectionReadsCurrentValue: boolean;
    detail: string;
  };
  passed: boolean;
}

const sameList = (a: Listed[], b: Listed[]): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * list_sources must return exactly what each key may read: 5 / 8 / 8 documents, no restricted
 * titles, only the current Leave Policy, and the same answer from the direct operation, MCP over
 * HTTP (real server process) and MCP over stdio (real child process).
 */
export async function runSourcesVerification(existing?: EvalRuntime): Promise<SourcesResult> {
  const config = loadEvaluationConfig();
  const { answerKeySha256 } = loadEvaluationCases();
  const runtime = existing ?? (await createRuntime({ config }));
  const server = new ChildServer();
  try {
    await server.start();
    const checks: SourceCheck[] = [];
    let hrDirect: Listed[] = [];
    for (const key of EVAL_KEYS) {
      const expected = [...EXPECTED_SOURCES[key]].sort();
      const apiKey = runtime.keys[key].apiKey;
      const lists: Partial<Record<"direct" | "mcp-http" | "mcp-stdio", Listed[]>> = {};
      const errors: Partial<Record<"direct" | "mcp-http" | "mcp-stdio", string>> = {};

      lists.direct = (await runtime.operations.listSources(runtime.contexts[key].scope)).sources;
      if (key === "hr") hrDirect = lists.direct;

      try {
        const http = await connectHttp(server.url, apiKey);
        lists["mcp-http"] = ((await callTool(http, "list_sources")).structured as { sources: Listed[] }).sources;
        await http.close();
      } catch (error) {
        errors["mcp-http"] = error instanceof Error ? error.name : "error";
      }
      try {
        const stdio = await connectStdio(apiKey);
        lists["mcp-stdio"] = ((await callTool(stdio.client, "list_sources")).structured as { sources: Listed[] }).sources;
        await stdio.client.close();
      } catch (error) {
        errors["mcp-stdio"] = error instanceof Error ? error.name : "error";
      }

      const summarise = (name: "direct" | "mcp-http" | "mcp-stdio") => {
        const list = lists[name];
        const ids = (list ?? []).map((s) => s.documentId).sort();
        return {
          count: ids.length, documentIds: ids,
          matchesExpected: list !== undefined && ids.length === expected.length && ids.every((id, i) => id === expected[i]),
          ...(errors[name] ? { error: errors[name] as string } : {}),
        };
      };
      const transports = { direct: summarise("direct"), "mcp-http": summarise("mcp-http"), "mcp-stdio": summarise("mcp-stdio") };
      const identical = Boolean(lists.direct && lists["mcp-http"] && lists["mcp-stdio"] && sameList(lists.direct, lists["mcp-http"]) && sameList(lists.direct, lists["mcp-stdio"]));
      checks.push({
        key, expectedCount: expected.length, expectedFromAnswerKey: KEY_SOURCE_TITLES[key], transports,
        titles: Object.fromEntries((lists.direct ?? []).map((s) => [s.documentId, s.title])), identicalAcrossTransports: identical,
        passed: Object.values(transports).every((t) => t.matchesExpected) && identical,
      });
    }

    // Versioning: only the current Leave Policy is listed and searchable.
    const leave = hrDirect.filter((s) => s.documentId === "hr-leave-policy");
    const hrScope = runtime.contexts.hr.scope;
    const found = await runtime.operations.search(hrScope, { query: "How many days of annual leave do employees get?", limit: 10 });
    const leaveResults = found.results.filter((r) => r.citation.documentId === "hr-leave-policy");
    const section = await runtime.operations.getSection(hrScope, { documentId: "hr-leave-policy", sectionId: "annual-leave" });
    const versioning = {
      leavePolicyListedOnce: leave.length === 1,
      leavePolicyVersion: leave[0]?.version ?? null,
      v1Listed: hrDirect.some((s) => s.documentId === "hr-leave-policy" && s.version === "1.0"),
      searchReturnsOnlyCurrentVersion: leaveResults.length > 0 && leaveResults.every((r) => r.citation.version === leave[0]?.version),
      sectionReadsCurrentValue: section !== null && /24 days/.test(section.content) && !/\b20 days\b/.test(section.content),
      detail: `${leaveResults.length} Leave Policy passages returned for a leave query, all version ${leave[0]?.version ?? "?"}`,
    };

    const result: SourcesResult = {
      meta: runMetadata(config, answerKeySha256),
      keys: checks, versioning,
      passed: checks.every((c) => c.passed) && versioning.leavePolicyListedOnce && versioning.leavePolicyVersion === "2.0" && !versioning.v1Listed && versioning.searchReturnsOnlyCurrentVersion && versioning.sectionReadsCurrentValue,
    };
    saveResult(RESULT_FILES.sources, result);
    return result;
  } finally {
    await server.stop();
    if (!existing) await runtime.close();
  }
}
