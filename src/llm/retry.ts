import { LlmError } from "./llm.types.js";

export interface RetryOptions {
  /** Retries after the first attempt (0 = a single attempt). */
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Stops waiting and retrying as soon as the caller's overall deadline passes. */
  signal?: AbortSignal | undefined;
  /** Injected so tests need neither real time nor real randomness. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  /** Called before each wait; receives codes and delays only, never request or response text. */
  onRetry?: (info: { attempt: number; code: LlmError["code"]; delayMs: number }) => void;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs `operation`, retrying ONLY failures that are explicitly retryable LlmErrors, at most
 * `maxRetries` times, with exponential backoff and full jitter:
 *   delay = random() * min(maxDelayMs, baseDelayMs * 2^attempt)
 * A provider's own wait hint is honoured when it fits within `maxDelayMs`; a longer one is not
 * waited out (the error is returned instead). Every other error, including every non-retryable
 * LlmError, is rethrown immediately.
 */
export async function withRetry<T>(operation: (attempt: number) => Promise<T>, options: RetryOptions): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  for (let attempt = 0; ; attempt++) {
    try {
      return await operation(attempt);
    } catch (error) {
      const retryable = error instanceof LlmError && error.retryable;
      if (!retryable || attempt >= options.maxRetries || options.signal?.aborted) throw error;

      const ceiling = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** attempt);
      let delayMs = random() * ceiling;
      if (error.retryAfterMs !== undefined) {
        if (error.retryAfterMs > options.maxDelayMs) throw error;
        delayMs = Math.max(delayMs, error.retryAfterMs);
      }
      options.onRetry?.({ attempt: attempt + 1, code: error.code, delayMs: Math.round(delayMs) });
      try {
        await sleep(delayMs, options.signal);
      } catch {
        throw error; // the overall deadline passed while waiting: report the last real failure
      }
    }
  }
}
