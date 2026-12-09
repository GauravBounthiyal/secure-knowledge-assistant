/**
 * The whole-question deadline passed (see AGENT_TIMEOUT_MS). Distinct from a single LLM call
 * timing out (LlmError), but mapped to the same generic 503 by the API. Carries no request data.
 */
export class AgentTimeoutError extends Error {
  constructor(options?: { cause: unknown }) {
    super("The answer agent exceeded its deadline", options);
    this.name = "AgentTimeoutError";
  }
}
