import { ApiError, GoogleGenAI } from "@google/genai";
import { z } from "zod";
import type { Logger } from "../../shared/logger.js";
import { LlmError, type LlmProvider, type LlmRequest } from "../llm.types.js";
import { withRetry, type RetryOptions } from "../retry.js";

/**
 * Everything that knows about Google's GenAI SDK lives in this file: no SDK type, error or
 * response shape is exported from it.
 *
 * The narrow structural types below describe the only part of the SDK used, so the adapter can
 * be tested with a fake client and the SDK's own (large) types stay out of the rest of the app.
 */
interface GeminiGenerateParams {
  model: string;
  contents: string;
  config: {
    systemInstruction: string;
    temperature: number;
    maxOutputTokens: number;
    abortSignal: AbortSignal;
    responseMimeType?: string;
    responseJsonSchema?: unknown;
  };
}

interface GeminiGenerateResponse {
  text?: string | undefined;
  candidates?: { finishReason?: string | undefined }[] | undefined;
  promptFeedback?: { blockReason?: string | undefined } | undefined;
}

export interface GeminiClient {
  models: { generateContent(params: GeminiGenerateParams): Promise<GeminiGenerateResponse> };
}

export interface GeminiProviderOptions {
  apiKey: string;
  model: string;
  timeoutMs: number;
  temperature: number;
  maxOutputTokens: number;
  retry: Pick<RetryOptions, "maxRetries" | "baseDelayMs" | "maxDelayMs"> & Partial<Pick<RetryOptions, "sleep" | "random">>;
  logger?: Logger;
  /** Replaces the real SDK client (tests). */
  client?: GeminiClient;
}

/** Gemini's `responseJsonSchema` takes plain JSON Schema; `$schema` is metadata it does not need. */
function toResponseSchema(schema: z.ZodType): unknown {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

const FINISHED_NORMALLY = new Set(["STOP", "FINISH_REASON_UNSPECIFIED"]);

function stripCodeFence(text: string): string {
  const match = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/.exec(text);
  return match?.[1] ?? text;
}

export class GeminiProvider implements LlmProvider {
  readonly name = "gemini";
  readonly model: string;
  private readonly client: GeminiClient;
  /** Everything except the API key, which is handed to the SDK client and not kept here. */
  private readonly options: Omit<GeminiProviderOptions, "apiKey" | "client">;

  constructor({ apiKey, client, ...options }: GeminiProviderOptions) {
    this.model = options.model;
    this.options = options;
    // The SDK's own retries are switched off (attempts: 1): this adapter owns the one retry policy.
    this.client = client ?? new GoogleGenAI({ apiKey, httpOptions: { retryOptions: { attempts: 1 } } });
  }

  /** Serialising the provider (for example into a log line) must never reach the key or the SDK client. */
  toJSON(): { provider: string; model: string } {
    return { provider: this.name, model: this.model };
  }

  async generateText(request: LlmRequest): Promise<string> {
    return this.call(request, undefined);
  }

  async generateStructured<T>(request: LlmRequest, schema: z.ZodType<T>): Promise<T> {
    const text = await this.call(request, toResponseSchema(schema));
    let json: unknown;
    try {
      json = JSON.parse(stripCodeFence(text));
    } catch (cause) {
      throw new LlmError("invalid_response", false, { cause });
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new LlmError("invalid_response", false, { cause: parsed.error });
    return parsed.data;
  }

  /** One logical call: bounded retries around single timed attempts. */
  private call(request: LlmRequest, responseJsonSchema: unknown): Promise<string> {
    const { logger } = this.options;
    return withRetry((attempt) => this.attempt(request, responseJsonSchema, attempt), {
      ...this.options.retry,
      signal: request.signal,
      onRetry: ({ attempt, code, delayMs }) =>
        logger?.warn({ provider: this.name, attempt, code, delayMs }, "retrying language model call"),
    });
  }

  private async attempt(request: LlmRequest, responseJsonSchema: unknown, _attempt: number): Promise<string> {
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const abortSignal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout;

    let response: GeminiGenerateResponse;
    try {
      response = await this.client.models.generateContent({
        model: this.model,
        contents: request.prompt,
        config: {
          systemInstruction: request.system,
          temperature: request.temperature ?? this.options.temperature,
          maxOutputTokens: request.maxOutputTokens ?? this.options.maxOutputTokens,
          abortSignal,
          ...(responseJsonSchema === undefined
            ? {}
            : { responseMimeType: "application/json", responseJsonSchema }),
        },
      });
    } catch (error) {
      throw this.classify(error, request.signal, timeout);
    }

    if (response.promptFeedback?.blockReason) throw new LlmError("content_blocked", false);
    const finish = response.candidates?.[0]?.finishReason;
    if (finish !== undefined && !FINISHED_NORMALLY.has(finish)) {
      // MAX_TOKENS means truncated (unusable); SAFETY, RECITATION and the rest mean declined.
      throw new LlmError(finish === "MAX_TOKENS" ? "invalid_response" : "content_blocked", false);
    }
    const text = response.text;
    if (typeof text !== "string" || text.trim() === "") throw new LlmError("invalid_response", false);
    return text;
  }

  /** Maps anything the SDK or network throws onto a controlled LlmError. */
  private classify(error: unknown, callerSignal: AbortSignal | undefined, attemptTimeout: AbortSignal): LlmError {
    if (error instanceof LlmError) return error;

    if (callerSignal?.aborted) return new LlmError("timeout", false, { cause: error }); // overall deadline
    if (attemptTimeout.aborted) return new LlmError("timeout", true, { cause: error });

    if (error instanceof ApiError) {
      const status = error.status;
      if (status === 429) return new LlmError("rate_limited", true, { cause: error });
      if (status === 401 || status === 403) return new LlmError("authentication", false, { cause: error });
      if (status === 408 || status === 504) return new LlmError("timeout", true, { cause: error });
      if (status >= 500) return new LlmError("provider_error", true, { cause: error });
      return new LlmError("provider_error", false, { cause: error }); // 400, 404 (unknown model), ...
    }
    // fetch() reports DNS, connection-reset and similar network failures as a TypeError.
    if (error instanceof TypeError) return new LlmError("provider_error", true, { cause: error });
    return new LlmError("provider_error", false, { cause: error });
  }
}
