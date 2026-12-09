import { canRead, type AccessScope } from "../../auth/access-scope.js";
import { toCitation, type Citation } from "../../knowledge/evidence.js";
import type { KnowledgeChunk } from "../../knowledge/knowledge.service.js";
import { findGroundingProblem, type GroundingProblem } from "./claim-grounding.js";
import type { AnswerDraft } from "./schemas.js";
import type { CheckedClaim, RefusalReason } from "./state.js";

export type DraftValidation =
  | { ok: true; text: string; citations: Citation[]; evidence: KnowledgeChunk[]; claims: CheckedClaim[] }
  | { ok: false; reason: RefusalReason };

function refusalFor(kind: GroundingProblem["kind"]): RefusalReason {
  if (kind === "figure" || kind === "unit") return "unsupported_figures";
  if (kind === "instruction") return "injected_instruction";
  return "unsupported_claim";
}

/**
 * Never trusts the model. A draft is accepted only if ALL of these hold.
 *
 * Structure and citations
 *   - the model says it can answer, and it made at least one claim;
 *   - EVERY claim has a statement and at least one citation (no uncited factual statement can be
 *     returned: the answer text is nothing but the claim statements);
 *   - every cited (documentId, sectionId) is a passage retrieved, above the relevance floor, and
 *     shown to the model in THIS request. A real document id from some other request, an
 *     accessible but unretrieved section, an invented id: none can match, because the pool is
 *     what this caller's scoped retrieval returned;
 *   - every cited chunk is readable by the caller's scope (a second check behind the SQL filter).
 *
 * Grounding, per claim, against ONLY the passages that claim cites
 *   - every number (digits or two..twenty as words) is in those passages or in the question;
 *   - a number that is in the passages is not attached to a different unit;
 *   - every mid-sentence capitalised name (months, roles, offices) is in those passages or the question;
 *   - at least half of its content words occur in those passages;
 *   - it does not read as an instruction addressed to an assistant (a fixed set of specific
 *     phrases, see `looksLikeInstruction`), even when it is a word-for-word quote of a passage.
 *
 * The returned citations, evidence and claims are rebuilt from the retrieved chunks, so what
 * reaches the client is retrieved metadata, never model-written citation text.
 *
 * LIMITS: this is lexical. It cannot tell "may" from "may not", a changed scope or an added
 * condition. The optional claim-verification step adds a model's semantic judgement; neither is
 * a proof. See the README.
 */
export function validateDraft(input: {
  scope: AccessScope;
  draft: AnswerDraft;
  evidence: KnowledgeChunk[];
  question: string;
}): DraftValidation {
  const { scope, draft, evidence, question } = input;
  if (!draft.canAnswer) return { ok: false, reason: "model_declined" };
  if (draft.claims.length === 0 || draft.claims.some((claim) => claim.statement.trim() === "")) {
    return { ok: false, reason: "empty_answer" };
  }
  if (draft.claims.some((claim) => claim.citations.length === 0)) return { ok: false, reason: "no_citations" };

  const claims: CheckedClaim[] = [];
  for (const claim of draft.claims) {
    const chunks = new Map<string, KnowledgeChunk>();
    for (const cited of claim.citations) {
      const matches = evidence.filter((chunk) => chunk.docId === cited.documentId && chunk.sectionId === cited.sectionId);
      if (matches.length === 0) return { ok: false, reason: "invalid_citation" };
      for (const chunk of matches) {
        if (!canRead(scope, chunk.team)) return { ok: false, reason: "invalid_citation" };
        chunks.set(chunk.chunkId, chunk);
      }
    }
    const problem = findGroundingProblem({
      statement: claim.statement,
      citedText: [...chunks.values()].map((chunk) => chunk.content).join("\n"),
      question,
    });
    if (problem) return { ok: false, reason: refusalFor(problem.kind) };
    claims.push({ statement: claim.statement.trim(), chunks: [...chunks.values()] });
  }

  const cited = new Map<string, KnowledgeChunk>();
  for (const claim of claims) for (const chunk of claim.chunks) cited.set(chunk.chunkId, chunk);
  const citations = new Map<string, Citation>();
  for (const chunk of cited.values()) citations.set(`${chunk.docId}\u0000${chunk.sectionId}`, toCitation(chunk));

  return {
    ok: true,
    text: claims.map((claim) => claim.statement).join(" "),
    citations: [...citations.values()],
    evidence: [...cited.values()],
    claims,
  };
}
