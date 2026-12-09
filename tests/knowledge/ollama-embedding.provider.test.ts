import { describe, expect, it, vi } from "vitest";
import { OllamaEmbeddingProvider } from "../../src/knowledge/embeddings/ollama-embedding.provider.js";
import { EmbeddingError } from "../../src/knowledge/embeddings/embedding.types.js";
import { DIMS } from "../helpers/embeddings.js";

const vec = (fill = 0.1): number[] => new Array<number>(DIMS).fill(fill);
const ok = (embeddings: unknown): Response => new Response(JSON.stringify({ model: "m", embeddings }), { status: 200 });
const fail = (status: number, error?: string): Response =>
  new Response(error === undefined ? "oops" : JSON.stringify({ error }), { status });

function makeProvider(
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  overrides: { maxRetries?: number; timeoutMs?: number; baseUrl?: string } = {},
) {
  const sleep = vi.fn(async () => {});
  const fetchMock = vi.fn(fetchImpl);
  const provider = new OllamaEmbeddingProvider({
    baseUrl: overrides.baseUrl ?? "http://ollama.test:11434",
    model: "nomic-embed-text",
    dimensions: DIMS,
    timeoutMs: overrides.timeoutMs ?? 1000,
    maxRetries: overrides.maxRetries ?? 2,
    fetch: fetchMock as unknown as typeof fetch,
    sleep,
  });
  return { provider, fetchMock, sleep };
}

const bodyOf = (call: unknown[]): { model: string; input: string[]; truncate: boolean } =>
  JSON.parse((call[1] as RequestInit).body as string);

describe("OllamaEmbeddingProvider", () => {
  it("calls POST /api/embed with the model, batched input and truncate disabled", async () => {
    const { provider, fetchMock } = makeProvider(async () => ok([vec(0.1), vec(0.2)]));
    const result = await provider.embed(["first", "second"], "document");

    expect(result).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0] as unknown[];
    expect(call[0]).toBe("http://ollama.test:11434/api/embed");
    expect((call[1] as RequestInit).method).toBe("POST");
    expect(bodyOf(call)).toEqual({
      model: "nomic-embed-text",
      input: ["search_document: first", "search_document: second"],
      truncate: false,
    });
  });

  it("uses the search_query: prefix for queries and the search_document: prefix for documents", async () => {
    const { provider, fetchMock } = makeProvider(async () => ok([vec()]));
    await provider.embed(["how many days"], "query");
    await provider.embed(["24 days"], "document");
    expect(bodyOf(fetchMock.mock.calls[0] as unknown[]).input).toEqual(["search_query: how many days"]);
    expect(bodyOf(fetchMock.mock.calls[1] as unknown[]).input).toEqual(["search_document: 24 days"]);
  });

  it("normalises a trailing slash in the base URL", async () => {
    const { provider, fetchMock } = makeProvider(async () => ok([vec()]), { baseUrl: "http://host.docker.internal:11434/" });
    await provider.embed(["x"], "query");
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe("http://host.docker.internal:11434/api/embed");
  });

  it("returns vectors in input order with the expected dimensions", async () => {
    const { provider } = makeProvider(async () => ok([vec(0.1), vec(0.2), vec(0.3)]));
    const result = await provider.embed(["a", "b", "c"], "document");
    expect(result.map((v) => v[0])).toEqual([0.1, 0.2, 0.3]);
    expect(result.every((v) => v.length === DIMS)).toBe(true);
  });

  it("does not call Ollama for an empty batch", async () => {
    const { provider, fetchMock } = makeProvider(async () => ok([]));
    expect(await provider.embed([], "document")).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("invalid responses are rejected, never returned", () => {
    it("rejects vectors with the wrong number of dimensions, without retrying", async () => {
      const { provider, fetchMock } = makeProvider(async () => ok([new Array(384).fill(0.1)]));
      const error = await provider.embed(["x"], "document").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(EmbeddingError);
      expect((error as EmbeddingError).message).toMatch(/384 dimensions, expected 768/);
      expect((error as EmbeddingError).retryable).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("rejects a response with fewer vectors than inputs", async () => {
      const { provider } = makeProvider(async () => ok([vec()]));
      await expect(provider.embed(["a", "b"], "document")).rejects.toThrow(/expected 2 embeddings but received 1/);
    });

    it("rejects a response without an embeddings array", async () => {
      const { provider } = makeProvider(async () => new Response(JSON.stringify({ embedding: [1] }), { status: 200 }));
      await expect(provider.embed(["a"], "document")).rejects.toThrow(/no 'embeddings' array/);
    });

    it("rejects non-numeric values", async () => {
      const bad = vec();
      (bad as unknown[])[5] = null;
      const { provider } = makeProvider(async () => ok([bad]));
      await expect(provider.embed(["a"], "document")).rejects.toBeInstanceOf(EmbeddingError);
    });
  });

  describe("failures and retries", () => {
    it("retries a 503 and then succeeds, backing off between attempts", async () => {
      let calls = 0;
      const { provider, fetchMock, sleep } = makeProvider(async () => (++calls < 3 ? fail(503, "overloaded") : ok([vec()])));
      await expect(provider.embed(["x"], "document")).resolves.toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(sleep).toHaveBeenCalledTimes(2);
      const [first, second] = sleep.mock.calls.map((c) => (c as unknown as number[])[0] as number);
      expect(second as number).toBeGreaterThan(first as number);
    });

    it("retries network errors", async () => {
      let calls = 0;
      const { provider, fetchMock } = makeProvider(async () => {
        if (++calls === 1) throw new TypeError("fetch failed");
        return ok([vec()]);
      });
      await expect(provider.embed(["x"], "document")).resolves.toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("gives up after maxRetries + 1 attempts with a retryable error", async () => {
      const { provider, fetchMock } = makeProvider(async () => fail(500, "boom"), { maxRetries: 2 });
      const error = (await provider.embed(["x"], "document").catch((e: unknown) => e)) as EmbeddingError;
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(error.message).toMatch(/HTTP 500.*boom.*gave up after 3 attempts/);
      expect(error.retryable).toBe(true);
    });

    it("does not retry client errors (404 unknown model, 400 bad input)", async () => {
      const notFound = makeProvider(async () => fail(404, "model 'x' not found"));
      await expect(notFound.provider.embed(["x"], "document")).rejects.toThrow(/HTTP 404.*not found/);
      expect(notFound.fetchMock).toHaveBeenCalledTimes(1);

      const tooLong = makeProvider(async () => fail(400, "the input length exceeds the context length"));
      const error = (await tooLong.provider.embed(["x"], "document").catch((e: unknown) => e)) as EmbeddingError;
      expect(error.retryable).toBe(false);
      expect(tooLong.fetchMock).toHaveBeenCalledTimes(1);
    });

    it("times out a hung request", async () => {
      const { provider } = makeProvider(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
        { timeoutMs: 30, maxRetries: 0 },
      );
      await expect(provider.embed(["x"], "document")).rejects.toThrow(/timed out after 30ms/);
    });

    it("treats a non-JSON success body as a retryable failure", async () => {
      const { provider, fetchMock } = makeProvider(async () => new Response("<html>", { status: 200 }), { maxRetries: 1 });
      await expect(provider.embed(["x"], "document")).rejects.toThrow(/not valid JSON/);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("never includes the embedded text in error messages", async () => {
      const secret = "CONFIDENTIAL-SALARY-DATA";
      const { provider } = makeProvider(async () => fail(500, "server error"), { maxRetries: 0 });
      const error = (await provider.embed([secret], "document").catch((e: unknown) => e)) as Error;
      expect(error.message).not.toContain(secret);

      const unreachable = makeProvider(async () => {
        throw new TypeError(`fetch failed for ${secret}`);
      }, { maxRetries: 0 });
      const networkError = (await unreachable.provider.embed([secret], "document").catch((e: unknown) => e)) as Error;
      expect(networkError.message).not.toContain(secret);
      expect(networkError.message).toMatch(/OLLAMA_BASE_URL/);
    });
  });
});
