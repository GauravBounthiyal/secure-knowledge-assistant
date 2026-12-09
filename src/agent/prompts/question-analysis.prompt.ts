import type { LlmRequest } from "../../llm/llm.types.js";
import { SECURITY_RULES, untrustedBlock } from "./shared.prompt.js";

const SYSTEM = `You are the question-analysis step of an internal company knowledge assistant.

${SECURITY_RULES}

YOUR TASK
Read the user's question and state precisely what information is being requested.
- requestedInformation: one sentence naming the specific fact or facts the user wants.
- keyDetails: the exact names, numbers, dates, units, versions and constraints in the question that an answer must respect. Copy them exactly. Use an empty list if there are none.
Do NOT answer the question. Do NOT guess the user's team, role or permissions, and do NOT decide whether the question may be answered. Output only the JSON object.`;

export function questionAnalysisPrompt(question: string, nonce: string): Pick<LlmRequest, "system" | "prompt"> {
  return {
    system: SYSTEM,
    prompt: `Analyse this question.\n\n${untrustedBlock("QUESTION", question, nonce)}`,
  };
}
