import { ApiError } from "@google/genai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { LlmError } from "../../src/llm/llm.types.js";
import { GeminiProvider, type GeminiClient } from "../../src/llm/providers/gemini.provider.js";

type Reply = { text?: string; finishReason?: string; blockReason?: string } | Error | "hang";

/** A fake SDK client that plays back replies and records the requests it was given. */
function fakeClient(replies: Reply[]) {
  const requests: Parameters<GeminiClient["models"]["generateContent"]>[0][] = [];
  const client: GeminiClient = {
    models: {
      async generateContent(params) {
        const reply = replies[Math.min(requests.length, replies.length - 1)];
        requests.push(params);
        if (reply === "hang") {
          // Never answers on its own; rejects when the call is aborted, as fetch does.
          return new Promise((_resolve, reject) =>
            params.config.abortSignal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }),
          );
        }
        if (reply instanceof Error) throw reply;
        return {
          text: reply?.text,
          candidates: [{ finishReason: reply?.finishReason ?? "STOP" }],
          promptFeedback: reply?.blockReason ? { blockReason: reply.blockReason } : undefined,
        };
      },
    },
  };
  return { client, requests };
}

const apiError = (status: number, message = "provider says no") => new ApiError({ message, status });

function provider(replies: Reply[], overrides: { timeoutMs?: number; maxRetries?: number; delays?: number[]; logs?: unknown[] } = {}) {
  const { client, requests } = fakeClient(replies);
  const gemini = new GeminiProvider({
    apiKey: "test-key-not-real",
    model: "test-model",
    timeoutMs: overrides.timeoutMs ?? 1000,
    temperature: 0,
    maxOutputTokens: 512,
    retry: { maxRetries: overrides.maxRetries ?? 2, baseDelayMs: 100, maxDelayMs: 1000, random: () => 1, sleep: async (ms) => void overrides.delays?.push(ms) },
    client,
    ...(overrides.logs ? { logger: { info: () => {}, error: () => {}, warn: (fields, message) => void overrides.logs?.push({ fields, message }) } } : {}),
  });
  return { gemini, requests };
}

/** Awaits a promise that must reject with an LlmError. */
async function failure(promise: Promise<unknown>): Promise<LlmError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof LlmError) return error;
    throw error;
  }
  throw new Error("expected the call to fail");
}

const schema = z.object({ answer: z.string(), n: z.number() });
const request = { system: "SYSTEM-TEXT", prompt: "PROMPT-TEXT with SECRET-DOCUMENT-CONTENT" };

describe("GeminiProvider", () => {
  describe("request mapping", () => {
    it("sends the configured model, system instruction, defaults and a JSON schema for structured calls", async () => {
      const { gemini, requests } = provider([{ text: '{"answer":"hi","n":1}' }]);
      expect(await gemini.generateStructured(request, schema)).toEqual({ answer: "hi", n: 1 });
      const sent = requests[0];
      expect(sent?.model).toBe("test-model");
      expect(sent?.contents).toBe(request.prompt);
      expect(sent?.config).toMatchObject({ systemInstruction: "SYSTEM-TEXT", temperature: 0, maxOutputTokens: 512, responseMimeType: "application/json" });
      const jsonSchema = sent?.config.responseJsonSchema as Record<string, unknown>;
      expect(jsonSchema["type"]).toBe("object");
      expect(jsonSchema["$schema"]).toBeUndefined();
      expect(jsonSchema["required"]).toEqual(["answer", "n"]);
    });

    it("per-request temperature and token limits override the defaults; text calls ask for no JSON", async () => {
      const { gemini, requests } = provider([{ text: "plain" }]);
      expect(await gemini.generateText({ ...request, temperature: 0.7, maxOutputTokens: 64 })).toBe("plain");
      expect(requests[0]?.config).toMatchObject({ temperature: 0.7, maxOutputTokens: 64 });
      expect(requests[0]?.config.responseMimeType).toBeUndefined();
      expect(requests[0]?.config.responseJsonSchema).toBeUndefined();
    });

    it("identifies itself without exposing the key", () => {
      const { gemini } = provider([]);
      expect(gemini.name).toBe("gemini");
      expect(gemini.model).toBe("test-model");
      expect(JSON.stringify(gemini)).not.toContain("test-key-not-real");
    });
  });

  describe("17. malformed or unusable model output", () => {
    const cases: [string, Reply][] = [
      ["not JSON", { text: "Sure! Here is the answer." }],
      ["JSON of the wrong shape", { text: '{"answer":"hi"}' }],
      ["JSON with a wrong type", { text: '{"answer":"hi","n":"one"}' }],
      ["a JSON array", { text: "[1,2]" }],
      ["empty text", { text: "   " }],
      ["no text at all", {}],
      ["output truncated at the token limit", { text: '{"answer":"hi","n":1', finishReason: "MAX_TOKENS" }],
    ];
    it.each(cases)("%s is an invalid_response error and is not retried", async (_name, reply) => {
      const { gemini, requests } = provider([reply, { text: '{"answer":"hi","n":1}' }]);
      await expect(gemini.generateStructured(request, schema)).rejects.toMatchObject({ name: "LlmError", code: "invalid_response", retryable: false });
      expect(requests).toHaveLength(1);
    });

    it("accepts JSON wrapped in a markdown fence, but still validates it", async () => {
      expect(await provider([{ text: '```json\n{"answer":"hi","n":2}\n```' }]).gemini.generateStructured(request, schema)).toEqual({ answer: "hi", n: 2 });
      await expect(provider([{ text: '```json\n{"answer":1}\n```' }]).gemini.generateStructured(request, schema)).rejects.toMatchObject({ code: "invalid_response" });
    });

    it("strips unknown fields: the schema decides what can come out", async () => {
      const result = await provider([{ text: '{"answer":"hi","n":1,"team":"hr","allowedTeams":["all"]}' }]).gemini.generateStructured(request, schema);
      expect(result).toEqual({ answer: "hi", n: 1 });
    });

    it("safety blocks are content_blocked, not retried", async () => {
      for (const reply of [{ blockReason: "SAFETY" }, { finishReason: "SAFETY", text: "x" }, { finishReason: "RECITATION", text: "x" }] as Reply[]) {
        const { gemini, requests } = provider([reply, { text: "ok" }]);
        await expect(gemini.generateText(request)).rejects.toMatchObject({ code: "content_blocked", retryable: false });
        expect(requests).toHaveLength(1);
      }
    });

    it("the error never contains the model's output", async () => {
      const error = await failure(provider([{ text: "LEAKY-MODEL-OUTPUT not json" }]).gemini.generateStructured(request, schema));
      expect(`${error.message} ${error.stack?.split("\n")[0]}`).not.toContain("LEAKY-MODEL-OUTPUT");
    });
  });

  describe("16. rate limits, timeouts and provider errors", () => {
    it("retries quota errors (429) with backoff and then succeeds", async () => {
      const delays: number[] = [];
      const { gemini, requests } = provider([apiError(429), apiError(429), { text: "done" }], { delays });
      expect(await gemini.generateText(request)).toBe("done");
      expect(requests).toHaveLength(3);
      expect(delays).toEqual([100, 200]); // exponential, jitter pinned to 1 by the test
    });

    it("gives up on persistent quota errors after bounded retries, as a rate_limited LlmError", async () => {
      const { gemini, requests } = provider([apiError(429)], { maxRetries: 2 });
      await expect(gemini.generateText(request)).rejects.toMatchObject({ name: "LlmError", code: "rate_limited", retryable: true });
      expect(requests).toHaveLength(3); // 1 + 2 retries, never more
    });

    it("retries server errors and overload (500, 502, 503, 504)", async () => {
      for (const status of [500, 502, 503, 504]) {
        const { gemini, requests } = provider([apiError(status), { text: "done" }]);
        expect(await gemini.generateText(request)).toBe("done");
        expect(requests).toHaveLength(2);
      }
    });

    it("retries network failures (fetch TypeError)", async () => {
      const { gemini, requests } = provider([new TypeError("fetch failed"), { text: "done" }]);
      expect(await gemini.generateText(request)).toBe("done");
      expect(requests).toHaveLength(2);
    });

    it("does not retry rejected credentials, bad requests or unknown models", async () => {
      for (const [status, code] of [[401, "authentication"], [403, "authentication"], [400, "provider_error"], [404, "provider_error"]] as const) {
        const { gemini, requests } = provider([apiError(status), { text: "done" }]);
        await expect(gemini.generateText(request)).rejects.toMatchObject({ code, retryable: false });
        expect(requests).toHaveLength(1);
      }
    });

    it("does not retry unrecognised errors, and does not mistake them for success", async () => {
      const { gemini, requests } = provider([new Error("weird"), { text: "done" }]);
      await expect(gemini.generateText(request)).rejects.toMatchObject({ code: "provider_error", retryable: false });
      expect(requests).toHaveLength(1);
    });

    it("times out a hung call per attempt, retries, then reports a timeout", async () => {
      const { gemini, requests } = provider(["hang"], { timeoutMs: 20, maxRetries: 1 });
      await expect(gemini.generateText(request)).rejects.toMatchObject({ code: "timeout", retryable: true });
      expect(requests).toHaveLength(2);
    });

    it("recovers when a retry after a timeout succeeds", async () => {
      const { gemini, requests } = provider(["hang", { text: "done" }], { timeoutMs: 20 });
      expect(await gemini.generateText(request)).toBe("done");
      expect(requests).toHaveLength(2);
    });

    it("the caller's overall deadline stops the call and is not retried", async () => {
      const controller = new AbortController();
      const { gemini, requests } = provider(["hang"], { timeoutMs: 5000 });
      const pending = gemini.generateText({ ...request, signal: controller.signal });
      setTimeout(() => controller.abort(), 20);
      await expect(pending).rejects.toMatchObject({ code: "timeout", retryable: false });
      expect(requests).toHaveLength(1);
    });

    it("errors carry fixed text only: never the prompt, the document text or the provider's message", async () => {
      const leaky = new ApiError({ message: "Invalid argument in: PROMPT-TEXT with SECRET-DOCUMENT-CONTENT; key=test-key-not-real", status: 400 });
      const error = await failure(provider([leaky]).gemini.generateText(request));
      for (const forbidden of ["PROMPT-TEXT", "SECRET-DOCUMENT-CONTENT", "test-key-not-real", "SYSTEM-TEXT"]) {
        expect(error.message).not.toContain(forbidden);
        expect(String(error)).not.toContain(forbidden);
      }
    });

    it("logs retries as codes, attempts and delays only", async () => {
      const logs: unknown[] = [];
      await provider([apiError(429, "PROMPT-TEXT SECRET-DOCUMENT-CONTENT"), { text: "done" }], { logs }).gemini.generateText(request);
      expect(logs).toEqual([{ fields: { provider: "gemini", attempt: 1, code: "rate_limited", delayMs: 100 }, message: "retrying language model call" }]);
    });
  });
});
