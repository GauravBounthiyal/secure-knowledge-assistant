import type { AgentStateType } from "./state.js";

export type AssessmentRoute = "generate_answer" | "rewrite_query" | "refuse";

/**
 * The one decision point after assessing evidence.
 *
 *   sufficient                         -> generate_answer
 *   insufficient, rewrite not yet used -> rewrite_query   (the single permitted rewrite)
 *   insufficient, rewrite used         -> refuse
 *
 * "At most one rewrite" is structural rather than a counter someone could forget to check:
 * `rewriteUsed` is set by the rewrite node itself, and this function can only return
 * "rewrite_query" while it is false. Missing or malformed assessments fail closed (insufficient).
 */
export function routeAfterAssessment(state: Pick<AgentStateType, "assessment" | "evidence" | "rewriteUsed">): AssessmentRoute {
  if (state.assessment?.sufficient === true && state.evidence.length > 0) return "generate_answer";
  return state.rewriteUsed ? "refuse" : "rewrite_query";
}

export type ValidationRoute = "verify_claims" | "__end__";

/** A validated candidate answer is verified when verification is on; a refusal ends the run. */
export function routeAfterValidation(
  state: Pick<AgentStateType, "outcome" | "checkedClaims">,
  verifyClaims: boolean,
): ValidationRoute {
  return verifyClaims && state.outcome?.status === "generated" && state.checkedClaims.length > 0 ? "verify_claims" : "__end__";
}
