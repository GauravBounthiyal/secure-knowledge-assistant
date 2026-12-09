import { describe, expect, it } from "vitest";
import { loadConfig, type LlmConfig } from "../../src/config/index.js";
import { createLlmProvider } from "../../src/llm/llm.factory.js";
import { LlmConfigError } from "../../src/llm/llm.types.js";

const base = { DATABASE_URL: "postgres://user:secret@localhost:5432/db" };
const llmOf = (env: Record<string, string>): LlmConfig => loadConfig({ ...base, ...env }).llm;

describe("LLM configuration and factory", () => {
  it("builds the Gemini provider from LLM_PROVIDER, LLM_MODEL and GEMINI_API_KEY", () => {
    const provider = createLlmProvider(llmOf({ LLM_PROVIDER: "gemini", LLM_MODEL: "some-model", GEMINI_API_KEY: "fake-key" }));
    expect(provider.name).toBe("gemini");
    expect(provider.model).toBe("some-model");
    expect(typeof provider.generateText).toBe("function");
    expect(typeof provider.generateStructured).toBe("function");
  });

  it("defaults to gemini, and has no default model (names and quotas change)", () => {
    const llm = llmOf({});
    expect(llm.provider).toBe("gemini");
    expect(llm.model).toBeUndefined();
    expect(llm.gemini.apiKey).toBeUndefined();
  });

  it("fails fast naming the missing variables, never values", () => {
    expect(() => createLlmProvider(llmOf({}))).toThrow(LlmConfigError);
    expect(() => createLlmProvider(llmOf({}))).toThrow(/LLM_MODEL, GEMINI_API_KEY/);

    const onlyKey = () => createLlmProvider(llmOf({ GEMINI_API_KEY: "super-secret-value" }));
    expect(onlyKey).toThrow(/LLM_MODEL/);
    expect(onlyKey).not.toThrow(/super-secret-value/);
    try {
      onlyKey();
    } catch (error) {
      expect(String(error)).not.toContain("super-secret-value");
    }
  });

  it("does not silently pick a model or provider when configuration is wrong", () => {
    expect(() => llmOf({ LLM_PROVIDER: "openai" })).toThrow(/LLM_PROVIDER/); // not implemented in this task
    expect(() => createLlmProvider(llmOf({ GEMINI_API_KEY: "k" }))).toThrow(LlmConfigError);
  });

  it("applies bounded defaults for timeouts, retries and generation parameters", () => {
    const llm = llmOf({});
    expect(llm).toMatchObject({ timeoutMs: 30_000, maxRetries: 2, retryBaseDelayMs: 500, retryMaxDelayMs: 8000, temperature: 0, maxOutputTokens: 4096 });
  });

  it("rejects out-of-range values with variable names only", () => {
    for (const env of [{ LLM_MAX_RETRIES: "50" }, { LLM_TIMEOUT_MS: "5" }, { LLM_TEMPERATURE: "9" }, { LLM_RETRY_BASE_DELAY_MS: "9000" }]) {
      expect(() => llmOf(env)).toThrow(/Invalid environment configuration/);
    }
    try {
      llmOf({ GEMINI_API_KEY: "super-secret-value", LLM_MAX_RETRIES: "50" });
    } catch (error) {
      expect(String(error)).not.toContain("super-secret-value");
    }
  });

  it("agent policy is configurable, with the floor defaulting to the cross-encoder's decision boundary", () => {
    expect(loadConfig(base).agent).toEqual({ minRelevanceScore: 0, timeoutMs: 90_000 });
    expect(loadConfig({ ...base, AGENT_MIN_RELEVANCE_SCORE: "-2.5", AGENT_TIMEOUT_MS: "20000" }).agent).toEqual({ minRelevanceScore: -2.5, timeoutMs: 20_000 });
  });
});
