import type { LlmConfig } from "../config/index.js";
import type { Logger } from "../shared/logger.js";
import { LlmConfigError, type LlmProvider } from "./llm.types.js";
import { GeminiProvider } from "./providers/gemini.provider.js";

/**
 * Builds the configured provider. This is the ONLY place that maps `LLM_PROVIDER` to an
 * implementation: adding OpenAI, Claude or Ollama means a new adapter in `providers/`, a new
 * enum value in the config, and one `case` here. The compiler flags this switch until the new
 * case exists, and the agent's nodes never change.
 *
 * Fails fast, naming missing variables only (never values), so a misconfigured server does not
 * start and then fail every question.
 */
export function createLlmProvider(config: LlmConfig, logger?: Logger): LlmProvider {
  switch (config.provider) {
    case "gemini": {
      const missing: string[] = [];
      if (!config.model) missing.push("LLM_MODEL");
      if (!config.gemini.apiKey) missing.push("GEMINI_API_KEY");
      if (!config.model || !config.gemini.apiKey) throw new LlmConfigError(missing);

      return new GeminiProvider({
        apiKey: config.gemini.apiKey,
        model: config.model,
        timeoutMs: config.timeoutMs,
        temperature: config.temperature,
        maxOutputTokens: config.maxOutputTokens,
        retry: {
          maxRetries: config.maxRetries,
          baseDelayMs: config.retryBaseDelayMs,
          maxDelayMs: config.retryMaxDelayMs,
        },
        ...(logger ? { logger } : {}),
      });
    }
    default: {
      const unsupported: never = config.provider;
      throw new LlmConfigError([`LLM_PROVIDER (unsupported: ${String(unsupported)})`]);
    }
  }
}
