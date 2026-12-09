import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { EMBEDDING_DIMENSIONS, loadConfig } from "../../src/config/index.js";

const validEnv = { DATABASE_URL: "postgres://user:secret@localhost:5432/db" };

describe("loadConfig", () => {
  it("applies defaults for optional variables", () => {
    const config = loadConfig(validEnv);
    expect(config).toEqual({
      nodeEnv: "development",
      host: "127.0.0.1",
      port: 3000,
      databaseUrl: validEnv.DATABASE_URL,
      embedding: {
        provider: "ollama",
        model: "nomic-embed-text",
        dimensions: EMBEDDING_DIMENSIONS,
        ollamaBaseUrl: "http://localhost:11434",
        batchSize: 32,
        concurrency: 2,
        timeoutMs: 30_000,
        maxRetries: 3,
      },
      retrieval: {
        vectorCandidates: 20,
        keywordCandidates: 20,
        mergedCandidates: 30,
        finalResults: 5,
        rrfK: 60,
      },
      reranker: {
        provider: "cross-encoder",
        model: "Xenova/ms-marco-MiniLM-L-6-v2",
        cacheDir: resolve(".cache/models"),
      },
      ingestion: {
        sampleDocsDir: resolve("sample_docs"),
        chunking: {
          strategy: "auto",
          maxChunkChars: 4000,
          chunkOverlapChars: 400,
          autoSubsectionMinWords: 2000,
        },
      },
      llm: {
        provider: "gemini",
        model: undefined, // no default: model names and quotas change
        timeoutMs: 30_000,
        maxRetries: 2,
        retryBaseDelayMs: 500,
        retryMaxDelayMs: 8000,
        temperature: 0,
        maxOutputTokens: 4096,
        gemini: { apiKey: undefined },
      },
      agent: { minRelevanceScore: 0, timeoutMs: 90_000, verifyClaims: true },
    });
  });

  it("coerces PORT and treats empty strings as unset", () => {
    expect(loadConfig({ ...validEnv, PORT: "8080" }).port).toBe(8080);
    expect(loadConfig({ ...validEnv, PORT: "" }).port).toBe(3000);
  });

  it("requires DATABASE_URL", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: "" })).toThrow(/DATABASE_URL/);
  });

  it("rejects a non-postgres DATABASE_URL", () => {
    expect(() => loadConfig({ DATABASE_URL: "mysql://localhost/db" })).toThrow(/DATABASE_URL/);
  });

  it("rejects invalid PORT, NODE_ENV and EMBEDDING_PROVIDER", () => {
    expect(() => loadConfig({ ...validEnv, PORT: "70000" })).toThrow(/PORT/);
    expect(() => loadConfig({ ...validEnv, PORT: "abc" })).toThrow(/PORT/);
    expect(() => loadConfig({ ...validEnv, NODE_ENV: "staging" })).toThrow(/NODE_ENV/);
    expect(() => loadConfig({ ...validEnv, EMBEDDING_PROVIDER: "openai" })).toThrow(
      /EMBEDDING_PROVIDER/,
    );
  });

  it("rejects EMBEDDING_DIMENSIONS that do not match the database column", () => {
    expect(() => loadConfig({ ...validEnv, EMBEDDING_DIMENSIONS: "1536" })).toThrow(
      /EMBEDDING_DIMENSIONS/,
    );
  });

  it("validates chunking settings", () => {
    expect(() => loadConfig({ ...validEnv, CHUNKING_STRATEGY: "paragraph" })).toThrow(
      /CHUNKING_STRATEGY/,
    );
    expect(() =>
      loadConfig({ ...validEnv, CHUNK_MAX_CHARS: "1000", CHUNK_OVERLAP_CHARS: "1000" }),
    ).toThrow(/CHUNK_OVERLAP_CHARS/);
    expect(loadConfig({ ...validEnv, CHUNKING_STRATEGY: "chapter" }).ingestion.chunking.strategy).toBe(
      "chapter",
    );
  });

  it("validates embedding and retrieval settings", () => {
    expect(loadConfig({ ...validEnv, EMBEDDING_BATCH_SIZE: "64" }).embedding.batchSize).toBe(64);
    expect(() => loadConfig({ ...validEnv, EMBEDDING_BATCH_SIZE: "0" })).toThrow(/EMBEDDING_BATCH_SIZE/);
    expect(() => loadConfig({ ...validEnv, EMBEDDING_CONCURRENCY: "99" })).toThrow(/EMBEDDING_CONCURRENCY/);
    expect(() =>
      loadConfig({ ...validEnv, RETRIEVAL_FINAL_RESULTS: "10", RETRIEVAL_MERGED_CANDIDATES: "5" }),
    ).toThrow(/RETRIEVAL_FINAL_RESULTS/);
    expect(() => loadConfig({ ...validEnv, RERANKER_PROVIDER: "cohere" })).toThrow(/RERANKER_PROVIDER/);
  });

  it("never includes secret values in error messages", () => {
    try {
      loadConfig({ DATABASE_URL: "mysql://user:supersecret@localhost/db" });
      expect.unreachable("loadConfig should have thrown");
    } catch (error) {
      expect((error as Error).message).not.toContain("supersecret");
    }
  });
});
