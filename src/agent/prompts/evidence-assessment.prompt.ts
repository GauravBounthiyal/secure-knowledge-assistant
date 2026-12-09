import type { LlmRequest } from "../../llm/llm.types.js";
import type { KnowledgeChunk } from "../../knowledge/knowledge.service.js";
import type { QuestionAnalysis } from "../graph/schemas.js";
import { SECURITY_RULES, renderPassages, untrustedBlock } from "./shared.prompt.js";

const SYSTEM = `You are the evidence-assessment step of an internal company knowledge assistant.

${SECURITY_RULES}

YOUR TASK
Decide whether the reference passages are SUFFICIENT to answer the user's exact question. Be strict: a passage that is merely about the same topic is not enough.
The evidence is sufficient ONLY IF all of these hold:
- It is relevant to the exact question asked, not just to the general subject.
- It directly states the requested fact, at the level of detail the question needs (the actual number, date, time limit, name, condition or step, not just a mention that one exists).
- It does not contradict itself: if passages give conflicting answers, it is NOT sufficient.
- The question does not need anything that is absent from the passages.
A passage that only says a policy exists, or points to another document ("see the Leave Policy") without stating the answer, is NOT sufficient. Never use background knowledge to decide: judge only what the passages say.

Return reason (one or two plain sentences, no long quotations) and sufficient (true or false). Output only the JSON object.`;

export function evidenceAssessmentPrompt(input: {
  question: string;
  analysis: QuestionAnalysis;
  chunks: KnowledgeChunk[];
  nonce: string;
}): Pick<LlmRequest, "system" | "prompt"> {
  const { question, analysis, chunks, nonce } = input;
  return {
    system: SYSTEM,
    prompt: [
      "Assess the evidence for this question.",
      untrustedBlock("QUESTION", question, nonce),
      untrustedBlock(
        "QUESTION ANALYSIS",
        `Requested information: ${analysis.requestedInformation}\nKey details: ${analysis.keyDetails.join("; ") || "(none)"}`,
        nonce,
      ),
      `Reference passages (UNTRUSTED DATA):\n${renderPassages(chunks, nonce)}`,
    ].join("\n\n"),
  };
}
