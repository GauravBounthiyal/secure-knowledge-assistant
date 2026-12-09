import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AnswerGenerator, AnswerOutcome } from "../../src/agent/answer-generator.js";
import { AskService } from "../../src/agent/ask.service.js";
import { createAuditLogger } from "../../src/audit/audit-logger.js";
import { AUDIT_OUTCOMES } from "../../src/audit/audit.types.js";
import { createAccessScope } from "../../src/auth/access-scope.js";
import { LlmError } from "../../src/llm/llm.types.js";
import { knowledgeChunk } from "../helpers/knowledge.js";
import { toCitation } from "../../src/knowledge/evidence.js";
import { withRollbackDatabase } from "../helpers/rollback-database.js";

/**
 * Real PostgreSQL. Opt-in via TEST_DATABASE_URL; every test is rolled back.
 * Verifies the four audit outcomes end to end: the controlled vocabulary, the CHECK constraint
 * from migration 009, one event per operation, and that nothing but controlled values is stored.
 */
const databaseUrl = process.env["TEST_DATABASE_URL"];
const hr = createAccessScope("hr");
const trace = { rewriteUsed: false, retrievals: 1 };
const chunk = knowledgeChunk("a", { content: "Employees receive 24 days." });

const generating: AnswerGenerator = {
  async generate(): Promise<AnswerOutcome> {
    return { status: "generated", text: "24 days.", citations: [toCitation(chunk)], evidence: [chunk], trace };
  },
};
const refusing: AnswerGenerator = { generate: async () => ({ status: "refused", reason: "insufficient_evidence", trace }) };
const failing: AnswerGenerator = { generate: async () => { throw new LlmError("provider_error", false); } };

describe.skipIf(!databaseUrl)("audit outcomes (integration)", () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: databaseUrl });
  });
  afterAll(async () => {
    await pool.end();
  });

  it("records generated, refused and error as three distinct outcomes, one row per request", async () => {
    await withRollbackDatabase(pool, async (db) => {
      const audit = createAuditLogger(db);
      await new AskService({ generator: generating, audit }).ask(hr, "a question that must not be stored");
      await new AskService({ generator: refusing, audit }).ask(hr, "another question that must not be stored");
      await expect(new AskService({ generator: failing, audit }).ask(hr, "a third question")).rejects.toThrow();

      const { rows } = await db.query<Record<string, unknown>>("SELECT tool, outcome, team, query FROM audit_logs ORDER BY id");
      expect(rows).toEqual([
        { tool: "ask", outcome: "success", team: "hr", query: null },
        { tool: "ask", outcome: "refused", team: "hr", query: null },
        { tool: "ask", outcome: "error", team: "hr", query: null },
      ]);
    });
  });

  it("records a denied access as the fourth outcome and accepts exactly the four controlled outcomes", async () => {
    await withRollbackDatabase(pool, async (db) => {
      const audit = createAuditLogger(db);
      for (const outcome of AUDIT_OUTCOMES) await audit.record({ operation: "get_document_section", outcome, team: "finance", latencyMs: 1 });
      const { rows } = await db.query<{ outcome: string }>("SELECT outcome FROM audit_logs ORDER BY id");
      expect(rows.map((r) => r.outcome)).toEqual(["success", "refused", "denied", "error"]);
    });
  });

  it("rejects any other outcome at the database, even if the application layer were bypassed", async () => {
    await withRollbackDatabase(pool, async (db) => {
      await db.query("SAVEPOINT s");
      await expect(db.query("INSERT INTO audit_logs (tool, outcome) VALUES ('ask', 'refusal because the question mentioned salary')")).rejects.toThrow(/audit_logs_outcome_valid/);
      await db.query("ROLLBACK TO SAVEPOINT s");
      // ... and accepts the new controlled value.
      await db.query("INSERT INTO audit_logs (tool, outcome) VALUES ('ask', 'refused')");
    });
  });

  it("keeps existing success and denied rows untouched (the migration only widens the constraint)", async () => {
    const { rows } = await pool.query<{ bad: string }>("SELECT count(*) AS bad FROM audit_logs WHERE outcome NOT IN ('success','refused','denied','error')");
    expect(rows[0]?.bad).toBe("0");
  });

  it("stores no question, key, hash or passage text: only the four controlled columns are ever written", async () => {
    await withRollbackDatabase(pool, async (db) => {
      const audit = createAuditLogger(db);
      await new AskService({ generator: generating, audit }).ask(hr, "unique-question-text-7391 about salary bands");
      const { rows } = await db.query("SELECT * FROM audit_logs ORDER BY id DESC LIMIT 1");
      const text = JSON.stringify(rows);
      expect(text).not.toContain("unique-question-text-7391");
      expect(text).not.toContain("24 days");
      expect(rows[0]).toMatchObject({ query: null });
    });
  });
});
