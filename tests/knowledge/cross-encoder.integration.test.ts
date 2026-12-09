import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CrossEncoderReranker } from "../../src/knowledge/reranking/cross-encoder.reranker.js";
import { rerank } from "../../src/knowledge/reranking/reranker.js";
import type { RerankDocument } from "../../src/knowledge/reranking/reranker.types.js";

/**
 * Runs the REAL cross-encoder (Xenova/ms-marco-MiniLM-L-6-v2, ONNX, CPU). Opt-in because the
 * first run downloads the model (~23 MB) from Hugging Face:  RERANKER_INTEGRATION=1 npm test
 */
describe.skipIf(!process.env["RERANKER_INTEGRATION"])("cross-encoder reranker (real model)", () => {
  const reranker = new CrossEncoderReranker({
    model: "Xenova/ms-marco-MiniLM-L-6-v2",
    cacheDir: resolve(".cache/models"),
  });

  const passages = [
    { id: "office", text: "Office Hours > The office is open from 9:30 to 18:00, Monday to Friday." },
    { id: "sick", text: "Sick Leave > Employees receive 10 days of paid sick leave per year." },
    { id: "bands", text: "Band Structure > Annual base salary ranges in USD are set by band." },
    { id: "annual", text: "Annual Leave > Full-time employees receive 24 days of paid annual leave per calendar year." },
  ];

  it("scores the passage that answers the question highest", async () => {
    const scores = await reranker.score("How many days of annual leave do employees get?", passages);
    expect(scores).toHaveLength(passages.length);
    const best = [...scores].sort((a, b) => b.score - a.score)[0];
    expect(best?.id).toBe("annual");
    const byId = Object.fromEntries(scores.map((s) => [s.id, s.score]));
    expect(byId["annual"]).toBeGreaterThan(0);
    expect(byId["office"]).toBeLessThan(0);
    expect(byId["bands"]).toBeLessThan(0);
  }, 120_000);

  it("is a genuine second stage: it corrects a wrong first-stage ordering", async () => {
    const wrongOrder = [passages[2], passages[0], passages[1], passages[3]] as { id: string; text: string }[];
    const result = await rerank(reranker, "What time does the office open?", wrongOrder, (p) => p, 2);
    expect(result[0]?.item.id).toBe("office");
    expect(result[0]?.originalRank).toBe(2);
  }, 120_000);

  it("scores more candidates than one model batch, deterministically and without altering the input", async () => {
    const many: RerankDocument[] = Array.from({ length: 20 }, (_, i) => ({ id: `d${i}`, text: i === 13 ? passages[3]?.text ?? "" : `Unrelated passage number ${i} about office parking.` }));
    const snapshot = structuredClone(many);
    const first = await reranker.score("annual leave days", many);
    const second = await reranker.score("annual leave days", many);
    expect(first).toEqual(second);
    expect(many).toEqual(snapshot);
    expect([...first].sort((a, b) => b.score - a.score)[0]?.id).toBe("d13");
  }, 120_000);

  it("copes with very long passages (truncated to the model limit)", async () => {
    const long = { id: "long", text: `${"filler words ".repeat(2000)} 24 days of annual leave` };
    const [score] = await reranker.score("annual leave", [long]);
    expect(Number.isFinite(score?.score)).toBe(true);
  }, 120_000);
});
