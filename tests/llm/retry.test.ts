import { describe, expect, it } from "vitest";
import { LlmError } from "../../src/llm/llm.types.js";
import { withRetry } from "../../src/llm/retry.js";

const noWait = async (): Promise<void> => {};

function flaky(failures: unknown[], result = "ok") {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    run: async (): Promise<string> => {
      const failure = failures[calls++];
      if (failure !== undefined) throw failure;
      return result;
    },
  };
}

describe("withRetry", () => {
  it("returns the first success without waiting", async () => {
    const op = flaky([]);
    expect(await withRetry(op.run, { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000, sleep: noWait })).toBe("ok");
    expect(op.calls).toBe(1);
  });

  it("retries retryable LlmErrors until success", async () => {
    const op = flaky([new LlmError("rate_limited", true), new LlmError("timeout", true)]);
    expect(await withRetry(op.run, { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000, sleep: noWait })).toBe("ok");
    expect(op.calls).toBe(3);
  });

  it("is bounded: gives up after maxRetries retries and rethrows the last error", async () => {
    const last = new LlmError("rate_limited", true);
    const op = flaky([new LlmError("rate_limited", true), new LlmError("rate_limited", true), last, new LlmError("rate_limited", true)]);
    await expect(withRetry(op.run, { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 1, sleep: noWait })).rejects.toBe(last);
    expect(op.calls).toBe(3); // 1 attempt + 2 retries, never more
  });

  it("maxRetries 0 means a single attempt", async () => {
    const op = flaky([new LlmError("timeout", true)]);
    await expect(withRetry(op.run, { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1, sleep: noWait })).rejects.toBeInstanceOf(LlmError);
    expect(op.calls).toBe(1);
  });

  it("never retries non-retryable LlmErrors or foreign errors", async () => {
    for (const failure of [new LlmError("authentication", false), new LlmError("invalid_response", false), new LlmError("content_blocked", false), new Error("boom"), "string"]) {
      const op = flaky([failure]);
      await expect(withRetry(op.run, { maxRetries: 5, baseDelayMs: 1, maxDelayMs: 1, sleep: noWait })).rejects.toBe(failure);
      expect(op.calls).toBe(1);
    }
  });

  it("backs off exponentially with full jitter, capped at maxDelayMs", async () => {
    const delays: number[] = [];
    const op = flaky(Array.from({ length: 5 }, () => new LlmError("provider_error", true)));
    await expect(
      withRetry(op.run, { maxRetries: 4, baseDelayMs: 100, maxDelayMs: 500, random: () => 1, sleep: async (ms) => void delays.push(ms) }),
    ).rejects.toBeInstanceOf(LlmError);
    expect(delays).toEqual([100, 200, 400, 500]); // 100 * 2^n, capped at 500 (random = 1 -> the ceiling)

    const jittered: number[] = [];
    await withRetry(flaky([new LlmError("timeout", true), new LlmError("timeout", true)]).run, {
      maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000, random: () => 0.25, sleep: async (ms) => void jittered.push(ms),
    });
    expect(jittered).toEqual([25, 50]); // random() * ceiling
  });

  it("honours a provider wait hint that fits, and gives up on one that does not", async () => {
    const delays: number[] = [];
    await withRetry(flaky([new LlmError("rate_limited", true, { retryAfterMs: 700 })]).run, {
      maxRetries: 2, baseDelayMs: 10, maxDelayMs: 1000, random: () => 0, sleep: async (ms) => void delays.push(ms),
    });
    expect(delays).toEqual([700]);

    const tooLong = new LlmError("rate_limited", true, { retryAfterMs: 60_000 });
    const op = flaky([tooLong]);
    await expect(withRetry(op.run, { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 1000, sleep: noWait })).rejects.toBe(tooLong);
    expect(op.calls).toBe(1);
  });

  it("stops retrying once the caller's deadline has passed", async () => {
    const controller = new AbortController();
    const failure = new LlmError("timeout", true);
    const op = flaky([failure, failure, failure]);
    controller.abort();
    await expect(withRetry(op.run, { maxRetries: 5, baseDelayMs: 1, maxDelayMs: 1, signal: controller.signal, sleep: noWait })).rejects.toBe(failure);
    expect(op.calls).toBe(1);
  });

  it("reports retries by code and delay only", async () => {
    const seen: unknown[] = [];
    await withRetry(flaky([new LlmError("rate_limited", true, { cause: new Error("prompt text: SECRET") })]).run, {
      maxRetries: 1, baseDelayMs: 10, maxDelayMs: 10, random: () => 1, sleep: noWait, onRetry: (info) => seen.push(info),
    });
    expect(seen).toEqual([{ attempt: 1, code: "rate_limited", delayMs: 10 }]);
  });
});
