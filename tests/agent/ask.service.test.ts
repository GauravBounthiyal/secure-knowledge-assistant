import { describe, expect, it } from "vitest";
import type { AnswerGenerator, AnswerInput, AnswerOutcome } from "../../src/agent/answer-generator.js";
import { AskService, REFUSAL_MESSAGE } from "../../src/agent/ask.service.js";
import { createAccessScope } from "../../src/auth/access-scope.js";
import { SNIPPET_MAX_CHARS, toCitation } from "../../src/knowledge/evidence.js";
import { LlmError } from "../../src/llm/llm.types.js";
import { createMemoryAudit } from "../helpers/auth.js";
import { knowledgeChunk } from "../helpers/knowledge.js";

const hr = createAccessScope("hr");
const trace = { rewriteUsed: false, retrievals: 1 };

const chunkA = knowledgeChunk("a", { content: "Employees receive 24 days." });
const chunkB = knowledgeChunk("b", { docId: "doc-a", chunkId: "chunk-b2", sectionId: "section-b", content: "Carry-over is 5 days." });

function generated(overrides: Partial<Extract<AnswerOutcome, { status: "generated" }>> = {}): AnswerOutcome {
  return { status: "generated", text: "24 days.", citations: [toCitation(chunkA)], evidence: [chunkA], trace, ...overrides };
}

function build(outcome: AnswerOutcome | Error) {
  const received: AnswerInput[] = [];
  const generator: AnswerGenerator = {
    async generate(input) {
      received.push(input);
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  };
  const { audit, events } = createMemoryAudit();
  return { service: new AskService({ generator, audit }), received, events };
}

describe("AskService", () => {
  it("hands the generator the authenticated scope object (not a team name) and the question", async () => {
    const { service, received } = build(generated());
    await service.ask(hr, "annual leave?");
    expect(received).toHaveLength(1);
    expect(received[0]?.scope).toBe(hr);
    expect(received[0]?.question).toBe("annual leave?");
  });

  describe("a generated answer", () => {
    it("returns the text, its citations, and exactly the evidence it rests on", async () => {
      const { service } = build(generated({ evidence: [chunkA, chunkB], citations: [toCitation(chunkA), toCitation(chunkB)] }));
      const result = await service.ask(hr, "q");
      expect(result.answer).toEqual({ status: "generated", text: "24 days.", citations: [toCitation(chunkA), toCitation(chunkB)], message: null });
      expect(result.evidence.status).toBe("retrieved");
      expect(result.evidence.items.map((i) => i.citation.sectionId)).toEqual(["section-a", "section-b"]);
      expect(result.evidence.items[0]).toMatchObject({ rank: 1, relevanceScore: 5, snippet: "Employees receive 24 days.", snippetTruncated: false });
    });

    it("lists each source document once", async () => {
      const { service } = build(generated({ evidence: [chunkA, chunkB], citations: [toCitation(chunkA), toCitation(chunkB)] }));
      expect((await service.ask(hr, "q")).sources).toEqual([{ documentId: "doc-a", documentTitle: "Title a", version: "1.0" }]);
    });

    it("truncates long evidence passages in the response and says so", async () => {
      const long = knowledgeChunk("long", { content: `24 ${"x".repeat(SNIPPET_MAX_CHARS + 500)}` });
      const { service } = build(generated({ evidence: [long], citations: [toCitation(long)] }));
      const item = (await service.ask(hr, "q")).evidence.items[0];
      expect(item?.snippetTruncated).toBe(true);
      expect(item?.snippet.endsWith("…")).toBe(true);
    });

    it("refuses to return a citation that is not backed by the evidence (defence in depth for any generator)", async () => {
      const { service, events } = build(generated({ citations: [{ ...toCitation(chunkA), documentId: "hr-salary-bands" }] }));
      await expect(service.ask(hr, "q")).rejects.toThrow(/not in its evidence/);
      expect(events.at(-1)).toMatchObject({ operation: "ask", outcome: "error", team: "hr" });
    });

    it("refuses to return a generated answer that has no text or no citations", async () => {
      for (const bad of [generated({ text: "  " }), generated({ citations: [] })]) {
        await expect(build(bad).service.ask(hr, "q")).rejects.toThrow(/no text or no citations/);
      }
    });
  });

  describe("a refusal", () => {
    const reasons = [
      "insufficient_evidence", "model_declined", "empty_answer", "no_citations", "invalid_citation", "unsupported_figures",
      "unsupported_claim", "contradicted_claim", "injected_instruction", "irrelevant_claim", "unverifiable_claims",
    ] as const;

    it.each(reasons)("returns the one fixed message with nothing else, for reason %s", async (reason) => {
      const result = await build({ status: "refused", reason, trace }).service.ask(hr, "What is Band C?");
      expect(result).toEqual({
        question: "What is Band C?",
        answer: { status: "refused", text: null, citations: [], message: REFUSAL_MESSAGE },
        evidence: { status: "none_found", items: [] },
        sources: [],
      });
    });

    it("is byte-identical for every refusal reason, so the reason cannot be told apart", async () => {
      const bodies = await Promise.all(reasons.map(async (reason) => JSON.stringify(await build({ status: "refused", reason, trace }).service.ask(hr, "q"))));
      expect(new Set(bodies).size).toBe(1);
    });

    it("uses the agreed wording", () => {
      expect(REFUSAL_MESSAGE).toBe("I don't know based on the available knowledge.");
    });
  });

  it("refuses a forged or missing scope before calling the generator or auditing", async () => {
    const { service, received, events } = build(generated());
    for (const scope of [{ team: "hr", allowedTeams: ["hr", "finance", "all"] }, "hr", null, undefined]) {
      await expect(service.ask(scope as never, "q")).rejects.toThrow(/access scope/);
    }
    expect(received).toEqual([]);
    expect(events).toEqual([]);
  });

  describe("audit", () => {
    it("audits the authenticated team, operation, outcome and latency, and never the question or results", async () => {
      const { service, events } = build(generated());
      await service.ask(hr, "What is the secret HR salary for Band C?");
      expect(events).toEqual([{ operation: "ask", outcome: "success", team: "hr", latencyMs: expect.any(Number) }]);
      const text = JSON.stringify(events);
      for (const secret of ["secret", "Band C", "doc-a", "Title a", "24 days"]) expect(text).not.toContain(secret);
    });

    it("audits a refusal as 'refused' (one event, no reason recorded), distinct from a generated answer", async () => {
      const { service, events } = build({ status: "refused", reason: "insufficient_evidence", trace });
      await service.ask(hr, "q");
      expect(events).toEqual([{ operation: "ask", outcome: "refused", team: "hr", latencyMs: expect.any(Number) }]);
      expect(JSON.stringify(events)).not.toContain("insufficient_evidence");
    });

    it("audits a failure as an error and propagates it unchanged (provider errors are never turned into answers)", async () => {
      const failure = new LlmError("rate_limited", true);
      const { service, events } = build(failure);
      await expect(service.ask(hr, "q")).rejects.toBe(failure);
      expect(events).toEqual([{ operation: "ask", outcome: "error", team: "hr", latencyMs: expect.any(Number) }]);
    });
  });
});
