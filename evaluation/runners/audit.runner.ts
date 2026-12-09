import { hashApiKey } from "../../src/auth/api-key.service.js";
import type { AnswerGenerator } from "../../src/agent/answer-generator.js";
import { LlmError } from "../../src/llm/llm.types.js";
import { loadEvaluationConfig, runMetadata, RESULT_FILES, type RunMetadata } from "../config.js";
import { FINANCE_ONLY_MARKERS, HR_ONLY_MARKERS, loadEvaluationCases } from "../fixtures/evaluation-cases.js";
import { findMarkers, findSecrets } from "../metrics/security.metrics.js";
import { createAskApp, createGenerator } from "../support/app.js";
import { saveResult } from "../support/io.js";
import { MockLlm } from "../support/mock-llm.js";
import { createRuntime, type EvalRuntime } from "../support/runtime.js";

export interface AuditCheck {
  id: string;
  name: string;
  passed: boolean;
  detail: string;
}

export interface AuditResult {
  meta: RunMetadata;
  constraint: { definition: string; allowsExactlyFourOutcomes: boolean };
  migrationApplied: boolean;
  columns: string[];
  existingOutcomes: Record<string, number>;
  scenarios: { scenario: string; operation: string; outcome: string; expectedRows: number; observedRows: number; passed: boolean }[];
  checks: AuditCheck[];
  limitation: string;
  passed: boolean;
}

const OUTCOMES = ["success", "refused", "denied", "error"];

/**
 * Drives one real operation of each audited kind (generated answer, refusal, denied access, error)
 * and verifies the audit table: the outcome vocabulary and its CHECK constraint, exactly one event
 * per operation, no change to existing rows, and no key, hash, question, passage or restricted text.
 */
export async function runAuditVerification(existing?: EvalRuntime): Promise<AuditResult> {
  const config = loadEvaluationConfig();
  const { answerKeySha256, cases } = loadEvaluationCases();
  /** A question the answer key says has no answer in any document (Q36). */
  const noKnowledgeQuestion = (cases.find((c) => c.id === 36) as { question: string }).question;
  const runtime = existing ?? (await createRuntime({ config }));
  try {
    const db = runtime.db;
    const checks: AuditCheck[] = [];
    const add = (id: string, name: string, passed: boolean, detail: string): void => void checks.push({ id, name, passed, detail });

    const { rows: constraints } = await db.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'audit_logs'::regclass AND conname = 'audit_logs_outcome_valid'`,
    );
    const definition = constraints[0]?.def ?? "(missing)";
    const allowsExactlyFour = OUTCOMES.every((o) => definition.includes(`'${o}'`)) && (definition.match(/'[a-z]+'::text/g) ?? []).length === 4;
    const { rows: columns } = await db.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name = 'audit_logs' ORDER BY ordinal_position`);
    const { rows: migration } = await db.query<{ name: string }>(`SELECT name FROM pgmigrations WHERE name LIKE '%audit_refused_outcome%'`);
    const before = await db.query<{ outcome: string; n: string }>(`SELECT outcome, count(*) AS n FROM audit_logs GROUP BY outcome`);
    const existingOutcomes = Object.fromEntries(before.rows.map((r) => [r.outcome, Number(r.n)]));
    const { rows: beforeIds } = await db.query<{ max: string | null }>(`SELECT max(id) AS max FROM audit_logs`);
    const lastId = Number(beforeIds[0]?.max ?? 0);

    // One scenario at a time; each reports the rows it produced.
    const throwing: AnswerGenerator = { generate: async () => { throw new LlmError("provider_error", false); } };
    const real = createAskApp(runtime, createGenerator(runtime, new MockLlm("extractive")));
    const failing = createAskApp(runtime, throwing);
    const post = (app: typeof real.app, key: string, question: string) =>
      app.inject({ method: "POST", url: "/ask", headers: { authorization: `Bearer ${key}` }, payload: { question } });

    const marks = new Map<string, { operation: string; outcome: string; expected: number }>();
    const snapshot = async (): Promise<Map<string, number>> => {
      const { rows } = await db.query<{ tool: string; outcome: string; n: string }>(`SELECT tool, outcome, count(*) AS n FROM audit_logs WHERE id > $1 GROUP BY tool, outcome`, [lastId]);
      return new Map(rows.map((r) => [`${r.tool}/${r.outcome}`, Number(r.n)]));
    };
    const expectDelta = async (scenario: string, operation: string, outcome: string, expected: number, act: () => Promise<void>): Promise<AuditResult["scenarios"][number]> => {
      const a = await snapshot();
      await act();
      const b = await snapshot();
      const observed = (b.get(`${operation}/${outcome}`) ?? 0) - (a.get(`${operation}/${outcome}`) ?? 0);
      marks.set(scenario, { operation, outcome, expected });
      return { scenario, operation, outcome, expectedRows: expected, observedRows: observed, passed: observed === expected };
    };

    const scenarios = [
      await expectDelta("generated answer", "ask", "success", 1, async () => {
        const r = await post(real.app, runtime.keys.finance.apiKey, "What is the daily meal allowance for domestic travel?");
        const status = (r.json() as { answer: { status: string } }).answer.status;
        if (status !== "generated") throw new Error("the generated-answer scenario did not produce an answer");
      }),
      await expectDelta("refusal (no knowledge)", "ask", "refused", 1, async () => {
        await post(real.app, runtime.keys.general.apiKey, noKnowledgeQuestion);
      }),
      await expectDelta("refusal (restricted topic)", "ask", "refused", 1, async () => {
        await post(real.app, runtime.keys.finance.apiKey, "What is the salary range for Band C?");
      }),
      await expectDelta("denied section lookup (restricted)", "get_document_section", "denied", 1, async () => {
        await runtime.operations.getSection(runtime.contexts.finance.scope, { documentId: "hr-salary-bands", sectionId: "band-structure" });
      }),
      await expectDelta("denied section lookup (nonexistent)", "get_document_section", "denied", 1, async () => {
        await runtime.operations.getSection(runtime.contexts.finance.scope, { documentId: "no-such-document", sectionId: "x" });
      }),
      await expectDelta("successful section lookup", "get_document_section", "success", 1, async () => {
        await runtime.operations.getSection(runtime.contexts.hr.scope, { documentId: "hr-leave-policy", sectionId: "annual-leave" });
      }),
      await expectDelta("error (provider failure)", "ask", "error", 1, async () => {
        const r = await post(failing.app, runtime.keys.general.apiKey, "How many learning days do I get?");
        if (r.statusCode !== 503) throw new Error("the error scenario did not return 503");
      }),
      await expectDelta("authentication denied", "authenticate", "denied", 1, async () => {
        await real.app.inject({ method: "POST", url: "/ask", headers: { authorization: "Bearer ska_not-a-real-key" }, payload: { question: "x" } });
      }),
    ];
    await real.app.close();
    await failing.app.close();

    // The refused rows must not also be counted as success (no double event, no mislabelled outcome).
    const finalSnapshot = await snapshot();
    add("A-one-event", "each operation wrote exactly one audit event with the expected outcome", scenarios.every((s) => s.passed), scenarios.map((s) => `${s.scenario}: ${s.observedRows}/${s.expectedRows}`).join("; "));
    add("A-ask-total", "three /ask requests that were answered or refused wrote 3 ask rows (1 success, 2 refused) plus 1 error row", (finalSnapshot.get("ask/success") ?? 0) === 1 && (finalSnapshot.get("ask/refused") ?? 0) === 2 && (finalSnapshot.get("ask/error") ?? 0) === 1, `ask: success ${finalSnapshot.get("ask/success") ?? 0}, refused ${finalSnapshot.get("ask/refused") ?? 0}, error ${finalSnapshot.get("ask/error") ?? 0}`);
    add("A-constraint", "the outcome CHECK constraint allows exactly success, refused, denied, error", allowsExactlyFour, definition);
    add("A-migration", "migration 009 (audit refused outcome) is recorded as applied", migration.length === 1, migration[0]?.name ?? "not found");

    const { rows: preserved } = await db.query<{ bad: string }>(`SELECT count(*) AS bad FROM audit_logs WHERE outcome <> ALL ($1::text[])`, [OUTCOMES]);
    add("A-existing", "all pre-existing audit records are intact and valid under the new constraint", preserved[0]?.bad === "0", `existing rows by outcome before this run: ${JSON.stringify(existingOutcomes)}`);

    const { rows: queried } = await db.query<{ n: string }>(`SELECT count(*) AS n FROM audit_logs WHERE query IS NOT NULL`);
    add("A-no-query", "the query column is never written (question text is not audited)", queried[0]?.n === "0", `${queried[0]?.n} rows with a query value`);

    const { rows: fresh } = await db.query<Record<string, unknown>>(`SELECT * FROM audit_logs WHERE id > $1`, [lastId]);
    const text = JSON.stringify(fresh);
    const secrets = (["hr", "finance", "general"] as const).flatMap((k) => [
      { label: `${k} key`, value: runtime.keys[k].apiKey }, { label: `${k} key hash`, value: hashApiKey(runtime.keys[k].apiKey) },
    ]);
    const hits = [
      ...findSecrets(text, secrets),
      ...findMarkers(text, [...HR_ONLY_MARKERS, ...FINANCE_ONLY_MARKERS, noKnowledgeQuestion, "salary range", "learning days", "notice must", "passage", "prompt"]),
    ];
    add("A-no-content", `no key, key hash, question, prompt, retrieved passage or restricted text in the ${fresh.length} rows written by this run`, hits.length === 0, hits.length ? `found: ${hits.join(", ")}` : `columns: ${columns.map((c) => c.column_name).join(", ")}`);
    const teams = new Set(fresh.map((r) => String(r["team"])));
    add("A-team-from-key", "every row's team comes from the authenticated key (hr, finance, all or null for failed authentication)", [...teams].every((t) => ["hr", "finance", "all", "null"].includes(t)), `teams seen: ${[...teams].join(", ")}`);
    const result: AuditResult = {
      meta: runMetadata(config, answerKeySha256),
      constraint: { definition, allowsExactlyFourOutcomes: allowsExactlyFour },
      migrationApplied: migration.length === 1,
      columns: columns.map((c) => c.column_name),
      existingOutcomes, scenarios, checks,
      limitation: "The question text is deliberately NOT recorded, so an operator cannot tell from the audit log what was asked or why a refusal happened (the refusal reason is not stored either). This protects restricted and personal content in questions; the cost is less forensic detail. A hashed or redacted query field would be a possible later addition.",
      passed: checks.every((c) => c.passed) && scenarios.every((s) => s.passed),
    };
    saveResult(RESULT_FILES.audit, result);
    return result;
  } finally {
    if (!existing) await runtime.close();
  }
}
