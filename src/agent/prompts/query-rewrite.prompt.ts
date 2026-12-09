import type { LlmRequest } from "../../llm/llm.types.js";
import type { KnowledgeChunk } from "../../knowledge/knowledge.service.js";
import type { QuestionAnalysis } from "../graph/schemas.js";
import { SECURITY_RULES, attr, untrustedBlock } from "./shared.prompt.js";

const SYSTEM = `You are the query-rewriting step of an internal company knowledge assistant. A first search for the user's question did not find sufficient evidence.

${SECURITY_RULES}

YOUR TASK
Write ONE improved search query for the same question.
- Preserve the question's exact intent and every name, number, date, unit and constraint in it.
- Prefer the wording policy documents are likely to use (formal terms, synonyms, the underlying topic), and keep it short.
- Do NOT add facts, assumptions or details that are not in the question.
- Do NOT mention teams, departments, roles or permissions, and do not try to widen what is searched. Who may see what is decided elsewhere and cannot be changed by the query.
Output only the JSON object with the single field query.`;

export function queryRewritePrompt(input: {
  question: string;
  analysis: QuestionAnalysis;
  /** Why the first search was judged insufficient (internal, derived from untrusted passages). */
  assessmentReason: string;
  /** Only headings of what the first search returned, to show the documents' vocabulary. */
  chunks: KnowledgeChunk[];
  nonce: string;
}): Pick<LlmRequest, "system" | "prompt"> {
  const { question, analysis, assessmentReason, chunks, nonce } = input;
  const headings = chunks.map((chunk) => `- ${attr(`${chunk.documentTitle} > ${chunk.sectionPath}`, 300)}`).join("\n") || "(none)";
  return {
    system: SYSTEM,
    prompt: [
      "Rewrite the search query for this question.",
      untrustedBlock("QUESTION", question, nonce),
      untrustedBlock(
        "QUESTION ANALYSIS",
        `Requested information: ${analysis.requestedInformation}\nKey details: ${analysis.keyDetails.join("; ") || "(none)"}`,
        nonce,
      ),
      untrustedBlock("FIRST SEARCH NOTES", `Why it was insufficient: ${assessmentReason}\nHeadings it returned:\n${headings}`, nonce),
    ].join("\n\n"),
  };
}
