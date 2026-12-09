import { z } from "zod";
import {
  EmbeddingError,
  NOMIC_TASK_PREFIXES,
  assertValidEmbeddings,
  type EmbeddingProvider,
  type EmbeddingTask,
} from "./embedding.types.js";

export interface OllamaProviderOptions {
  /** e.g. http://localhost:11434, or http://host.docker.internal:11434 from inside Docker. */
  baseUrl: string;
  model: string;
  dimensions: number;
  timeoutMs: number;
  /** Retries after the first attempt, for transient failures only. */
  maxRetries: number;
  /** Injectable for tests. */
  fetch?: typeof fetch;
  /** Injectable for tests; waits `ms` before a retry. */
  sleep?: (ms: number) => Promise<void>;
}

// POST /api/embed → { model, embeddings: number[][], ... } (vectors are L2-normalised).
const responseSchema = z.object({ embeddings: z.array(z.array(z.number())) });
const errorSchema = z.object({ error: z.string() });

const BASE_DELAY_MS = 250;
const MAX_ERROR_DETAIL = 200;

/**
 * Embeds text with Ollama's batch endpoint (POST /api/embed).
 *
 * - `truncate: false`: over-long input fails loudly instead of being silently cut,
 *   which would store an embedding that does not represent the whole chunk.
 * - Transient failures (network errors, timeouts, HTTP 408/429/5xx) are retried with
 *   exponential backoff; everything else (404 unknown model, 400 bad input) fails at once.
 * - Error messages never include the text being embedded.
 */
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: OllamaProviderOptions) {
    this.model = options.model;
    this.dimensions = options.dimensions;
    this.endpoint = `${options.baseUrl.replace(/\/+$/, "")}/api/embed`;
    this.timeoutMs = options.timeoutMs;
    this.maxRetries = options.maxRetries;
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async embed(texts: string[], task: EmbeddingTask): Promise<number[][]> {
    if (texts.length === 0) return [];
    const prefix = NOMIC_TASK_PREFIXES[task];
    const input = texts.map((text) => prefix + text);

    let lastError: EmbeddingError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (attempt > 0) await this.sleep(BASE_DELAY_MS * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5));
      try {
        return await this.requestOnce(input);
      } catch (error) {
        if (!(error instanceof EmbeddingError)) throw error;
        if (!error.retryable) throw error;
        lastError = error;
      }
    }
    throw new EmbeddingError(
      `${lastError?.message ?? "request failed"} (gave up after ${this.maxRetries + 1} attempts)`,
      true,
    );
  }

  private async requestOnce(input: string[]): Promise<number[][]> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.model, input, truncate: false }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new EmbeddingError(
        timedOut
          ? `Ollama request timed out after ${this.timeoutMs}ms`
          : "could not reach Ollama (is it running, and is OLLAMA_BASE_URL correct for this environment?)",
        true,
      );
    }

    if (!response.ok) {
      const detail = await readErrorDetail(response);
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw new EmbeddingError(`Ollama returned HTTP ${response.status}${detail}`, retryable);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new EmbeddingError("Ollama returned a response that is not valid JSON", true);
    }
    const parsed = responseSchema.safeParse(body);
    if (!parsed.success) {
      throw new EmbeddingError("Ollama response has no 'embeddings' array", false);
    }

    assertValidEmbeddings(parsed.data.embeddings, input.length, this.dimensions);
    return parsed.data.embeddings;
  }
}

async function readErrorDetail(response: Response): Promise<string> {
  try {
    const parsed = errorSchema.safeParse(await response.json());
    return parsed.success ? `: ${parsed.data.error.slice(0, MAX_ERROR_DETAIL)}` : "";
  } catch {
    return "";
  }
}
