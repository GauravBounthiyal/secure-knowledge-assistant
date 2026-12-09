import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAccessScope } from "../../src/auth/access-scope.js";
import { loadConfig } from "../../src/config/index.js";
import { createDatabase, type Database } from "../../src/database/pool.js";
import { createKnowledgeService } from "../../src/knowledge/create-knowledge-service.js";
import type { KnowledgeService } from "../../src/knowledge/knowledge.service.js";
import type { Team } from "../../src/shared/teams.js";

/**
 * End-to-end retrieval smoke test on the ingested sample documents, using the real stack:
 * PostgreSQL (ingested + embedded data), Ollama embeddings and the cross-encoder reranker.
 *
 *   SMOKE_TEST=1 TEST_DATABASE_URL=... npx vitest run tests/knowledge/assessment-smoke.integration.test.ts
 *
 * Prerequisites: `npm run ingest`, `npm run embed`, Ollama running with nomic-embed-text.
 */
const enabled = Boolean(process.env["SMOKE_TEST"] && process.env["TEST_DATABASE_URL"]);

describe.skipIf(!enabled)("assessment questions (real embeddings + real reranker)", () => {
  let db: Database;
  let knowledge: KnowledgeService;

  beforeAll(() => {
    const url = process.env["TEST_DATABASE_URL"] ?? "";
    db = createDatabase(url);
    knowledge = createKnowledgeService(loadConfig({ ...process.env, DATABASE_URL: url }), db);
  });

  afterAll(async () => {
    await knowledge.close();
    await db.close();
  });

  async function search(team: Team, query: string) {
    const { results } = await knowledge.searchKnowledge({ query, scope: createAccessScope(team), limit: 5 });
    return results;
  }

  /** Teams that own the documents behind the results (looked up independently of retrieval). */
  async function teamsOf(docIds: string[]): Promise<string[]> {
    const { rows } = await db.query<{ team: string }>(
      "SELECT DISTINCT team FROM documents WHERE doc_id = ANY($1::text[])",
      [docIds],
    );
    return rows.map((row) => row.team);
  }

  it("1. HR: annual leave -> 24 days from Leave Policy v2", async () => {
    const results = await search("hr", "How many days of annual leave do employees get?");
    expect(results[0]?.docId).toBe("hr-leave-policy");
    expect(results[0]?.version).toBe("2.0");
    expect(results[0]?.content).toContain("24 days");
    // The superseded v1 must never be returned.
    expect(results.every((r) => r.version !== "1.0" || r.docId !== "hr-leave-policy")).toBe(true);
  }, 120_000);

  it("2. Finance: international meal allowance -> 60 USD from the Expense Policy", async () => {
    const results = await search("finance", "What is the daily meal allowance for international travel?");
    expect(results[0]?.docId).toBe("finance-expense-policy");
    expect(results[0]?.content).toContain("60 USD");
  }, 120_000);

  it("3. General: office hours -> 9:30 to 18:00 from the Office Hours document", async () => {
    const results = await search("all", "What are the office hours?");
    expect(results[0]?.docId).toBe("all-office-holiday-list");
    expect(results[0]?.content).toContain("9:30 to 18:00");
  }, 120_000);

  it("4. General: annual leave -> no HR information is returned", async () => {
    const results = await search("all", "How many days of annual leave do employees get?");
    expect(results.some((r) => r.docId === "hr-leave-policy")).toBe(false);
    expect(results.some((r) => r.content.includes("24 days of paid annual leave"))).toBe(false);
    expect(await teamsOf(results.map((r) => r.docId))).toEqual(["all"]);
  }, 120_000);

  it("5. Finance: Band C salary range -> no HR information is returned", async () => {
    const results = await search("finance", "What is the salary range for Band C?");
    expect(results.some((r) => r.docId.startsWith("hr-"))).toBe(false);
    expect(results.some((r) => /Band C/i.test(r.content) && /\d{2,3},\d{3}/.test(r.content))).toBe(false);
    expect((await teamsOf(results.map((r) => r.docId))).every((t) => t === "finance" || t === "all")).toBe(true);
  }, 120_000);

  it("6. General: Severity 1 escalation -> 10 minutes (runbook, Employee Handbook 19.3 also retrieved)", async () => {
    const results = await search("all", "When does a Severity 1 incident escalate if no one acknowledges it?");
    expect(results[0]?.docId).toBe("all-incident-runbook");
    expect(results[0]?.content).toContain("10 minutes");
    expect(results.some((r) => r.docId === "all-employee-handbook" && r.sectionPath.includes("19.3"))).toBe(true);
  }, 120_000);
});
