import { END, START, StateGraph } from "@langchain/langgraph";
import type { AgentDeps } from "./deps.js";
import { createAnalyzeQuestionNode } from "./nodes/analyze-question.js";
import { createAssessEvidenceNode } from "./nodes/assess-evidence.js";
import { createGenerateAnswerNode } from "./nodes/generate-answer.js";
import { createRetrieveEvidenceNode } from "./nodes/retrieve-evidence.js";
import { createRewriteQueryNode } from "./nodes/rewrite-query.js";
import { createRefuseNode, createValidateAnswerNode } from "./nodes/validate-answer.js";
import { createVerifyClaimsNode } from "./nodes/verify-claims.js";
import { routeAfterAssessment, routeAfterValidation } from "./routing.js";
import { AgentState } from "./state.js";

/**
 * Longest possible path is 9 steps (analyze, retrieve, assess, rewrite, retrieve, assess, generate,
 * validate, verify), so 16 only stops a wiring bug, never a legitimate run.
 */
export const GRAPH_RECURSION_LIMIT = 16;

/**
 *   START -> analyze_question -> retrieve_evidence -> assess_evidence
 *     assess_evidence --sufficient--------------------------> generate_answer -> validate_answer
 *     validate_answer --candidate answer, verification on---> verify_claims -> END
 *     validate_answer --refused, or verification off--------> END
 *     assess_evidence --insufficient, rewrite unused--------> rewrite_query -> retrieve_evidence
 *     assess_evidence --insufficient, rewrite already used--> refuse -> END
 *
 * The second assessment cannot reach rewrite_query: that is decided in `routeAfterAssessment`.
 * There is no checkpointer, so no state is persisted between or after requests.
 */
export function buildAnswerGraph(deps: AgentDeps) {
  return new StateGraph(AgentState)
    .addNode("analyze_question", createAnalyzeQuestionNode(deps))
    .addNode("retrieve_evidence", createRetrieveEvidenceNode(deps))
    .addNode("assess_evidence", createAssessEvidenceNode(deps))
    .addNode("rewrite_query", createRewriteQueryNode(deps))
    .addNode("generate_answer", createGenerateAnswerNode(deps))
    .addNode("validate_answer", createValidateAnswerNode())
    .addNode("verify_claims", createVerifyClaimsNode(deps))
    .addNode("refuse", createRefuseNode())
    .addEdge(START, "analyze_question")
    .addEdge("analyze_question", "retrieve_evidence")
    .addEdge("retrieve_evidence", "assess_evidence")
    .addConditionalEdges("assess_evidence", routeAfterAssessment, ["generate_answer", "rewrite_query", "refuse"])
    .addEdge("rewrite_query", "retrieve_evidence")
    .addEdge("generate_answer", "validate_answer")
    .addConditionalEdges("validate_answer", (state) => routeAfterValidation(state, deps.policy.verifyClaims), ["verify_claims", END])
    .addEdge("verify_claims", END)
    .addEdge("refuse", END)
    .compile();
}

export type AnswerGraph = ReturnType<typeof buildAnswerGraph>;
