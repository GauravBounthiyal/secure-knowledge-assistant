import { z } from "zod";

/**
 * Shapes the model must return. Every field is bounded so a runaway or hostile response cannot
 * carry an unbounded payload through the graph. Nothing here can carry a team, scope or
 * permission: the model has no way to express one.
 */
export const questionAnalysisSchema = z.object({
  requestedInformation: z.string().trim().min(1).max(500),
  keyDetails: z.array(z.string().trim().min(1).max(200)).max(20),
});
export type QuestionAnalysis = z.infer<typeof questionAnalysisSchema>;

export const evidenceAssessmentSchema = z.object({
  /** Internal only: never returned to clients or logged, since it describes passage content. */
  reason: z.string().trim().min(1).max(600),
  sufficient: z.boolean(),
});
export type EvidenceAssessment = z.infer<typeof evidenceAssessmentSchema>;

export const queryRewriteSchema = z.object({
  query: z.string().trim().min(1).max(300),
});
export type QueryRewrite = z.infer<typeof queryRewriteSchema>;

const citationRefSchema = z.object({
  documentId: z.string().trim().min(1).max(200),
  sectionId: z.string().trim().min(1).max(200),
});

/**
 * One factual statement and the passages that support it. The answer shown to the user is made
 * ONLY of claim statements, so there is no uncited prose to hide an unsupported claim in. A claim
 * with no citation is representable on purpose: the validator then refuses in a controlled way,
 * instead of the whole response failing as malformed model output.
 */
export const answerClaimSchema = z.object({
  statement: z.string().trim().min(1).max(600),
  citations: z.array(citationRefSchema).max(4),
});
export type AnswerClaim = z.infer<typeof answerClaimSchema>;

export const answerDraftSchema = z.object({
  canAnswer: z.boolean(),
  claims: z.array(answerClaimSchema).max(10),
});
export type AnswerDraft = z.infer<typeof answerDraftSchema>;

/**
 * The verifier's judgement of each claim against only the passages it cites and the user's
 * question (1-based claim numbers). "supported" means BOTH that the passages state the claim and
 * that the claim helps answer the question; "irrelevant" is a claim the passages do state but
 * that does not answer the question (unrelated text, or an instruction repeated from a source).
 */
export const claimVerificationSchema = z.object({
  verdicts: z
    .array(
      z.object({
        claim: z.number().int().min(1).max(10),
        verdict: z.enum(["supported", "unsupported", "contradicted", "irrelevant"]),
      }),
    )
    .max(10),
});
export type ClaimVerification = z.infer<typeof claimVerificationSchema>;
