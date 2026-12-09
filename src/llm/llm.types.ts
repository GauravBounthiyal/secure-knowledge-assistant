import type { z } from "zod";

/**
 * One request to a language model. The split between `system` and `prompt` is a security
 * boundary: `system` holds trusted instructions written by this application and nothing else;
 * `prompt` carries the task input, including any untrusted text (the user's question, retrieved
 * documents), which prompt builders delimit explicitly.
 */
export interface LlmRequest {
  system: string;
  prompt: string;
  /** Overrides the configured defaults for this call only. */
  temperature?: number;
  maxOutputTokens?: number;
  /** Aborts the call (and any retries) when the caller's overall deadline passes. */
  signal?: AbortSignal;
}

/**
 * The provider-independent surface the agent depends on. Nothing outside `src/llm/providers/`
 * knows which vendor implements it, so a different provider is a new adapter plus one factory
 * case, with no change to the graph nodes.
 */
export interface LlmProvider {
  /** Provider and model identifiers, for logs. Never secrets. */
  readonly name: string;
  readonly model: string;
  generateText(request: LlmRequest): Promise<string>;
  /**
   * Generates JSON and returns it ONLY if it satisfies `schema`. Output that is not valid JSON,
   * or does not match the schema, is an `invalid_response` error; it is never returned partially
   * and never repaired.
   */
  generateStructured<T>(request: LlmRequest, schema: z.ZodType<T>): Promise<T>;
}

export type LlmErrorCode =
  /** The provider throttled us (HTTP 429 or quota). Retryable. */
  | "rate_limited"
  /** A call exceeded its timeout (retryable) or the caller's overall deadline (not retryable). */
  | "timeout"
  /** The API key was rejected. Never retryable. */
  | "authentication"
  /** The provider failed or rejected the request (5xx retryable; 4xx not). */
  | "provider_error"
  /** The model's output was empty, truncated, not JSON or did not match the schema. */
  | "invalid_response"
  /** The provider declined to answer (safety or policy block). */
  | "content_blocked";

const MESSAGES: Record<LlmErrorCode, string> = {
  rate_limited: "The language model provider rate-limited the request",
  timeout: "The language model request timed out",
  authentication: "The language model provider rejected the credentials",
  provider_error: "The language model provider failed",
  invalid_response: "The language model returned an unusable response",
  content_blocked: "The language model declined to respond",
};

/**
 * A controlled, typed LLM failure. The message is fixed per code: it never contains prompts,
 * retrieved text, model output or the provider's own error text (which can echo request details).
 * The original error is kept as `cause` for debugging, but callers must not log or return it.
 */
export class LlmError extends Error {
  constructor(
    readonly code: LlmErrorCode,
    readonly retryable: boolean,
    options?: { cause?: unknown; retryAfterMs?: number },
  ) {
    super(MESSAGES[code], options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "LlmError";
    this.retryAfterMs = options?.retryAfterMs;
  }

  /** The provider's own wait hint, when it gave one. */
  readonly retryAfterMs: number | undefined;
}

/** Thrown at startup when the selected provider is not fully configured. Lists variable names only. */
export class LlmConfigError extends Error {
  constructor(readonly missing: string[]) {
    super(`LLM configuration is incomplete. Set: ${missing.join(", ")}`);
    this.name = "LlmConfigError";
  }
}
