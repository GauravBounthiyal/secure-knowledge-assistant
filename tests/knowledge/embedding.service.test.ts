import { describe, expect, it } from "vitest";
import type { Database } from "../../src/database/pool.js";
import type {
  ChunkEmbeddingRepository,
  PendingChunk,
} from "../../src/database/repositories/chunk-embedding.repository.js";
import { EmbeddingService, buildEmbeddingText } from "../../src/knowledge/embeddings/embedding.service.js";
import { EmbeddingError } from "../../src/knowledge/embeddings/embedding.types.js";
import type { Logger } from "../../src/shared/logger.js";
import { DIMS, FakeEmbeddingProvider, topicVector } from "../helpers/embeddings.js";

/** In-memory stand-in for the repository: tracks which chunks still lack an embedding. */
class FakeRepository implements ChunkEmbeddingRepository {
  readonly stored = new Map<string, number[]>();
  saveCalls = 0;
  constructor(
    readonly chunks: PendingChunk[],
    private readonly superseded = 0,
  ) {}
  async fetchPending(_q: unknown, afterId: string | null, limit: number) {
    return this.chunks.filter((c) => !this.stored.has(c.id) && (afterId === null || c.id > afterId)).slice(0, limit);
  }
  async countPending() {
    return this.chunks.filter((c) => !this.stored.has(c.id)).length;
  }
  async countSkippedSuperseded() {
    return this.superseded;
  }
  async saveEmbeddings(_q: unknown, items: { chunkId: string; embedding: number[] }[]) {
    this.saveCalls++;
    let written = 0;
    for (const item of items) {
      if (!this.stored.has(item.chunkId)) {
        this.stored.set(item.chunkId, item.embedding);
        written++;
      }
    }
    return written;
  }
}

const makeChunks = (count: number): PendingChunk[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    content: `content ${i}`,
    sectionPath: `Section ${i}`,
    documentTitle: "Doc",
  }));

const db = {} as Database;
const logger = (): Logger & { entries: unknown[] } => {
  const entries: unknown[] = [];
  return {
    entries,
    info: (f) => void entries.push(f),
    warn: (f) => void entries.push(f),
    error: (f) => void entries.push(f),
  };
};

function service(
  repository: FakeRepository,
  provider: FakeEmbeddingProvider,
  options: { batchSize?: number; concurrency?: number; logger?: Logger } = {},
) {
  return new EmbeddingService({
    db,
    repository,
    provider,
    batchSize: options.batchSize ?? 32,
    concurrency: options.concurrency ?? 2,
    ...(options.logger ? { logger: options.logger } : {}),
  });
}

describe("EmbeddingService.embedPendingChunks", () => {
  it("embeds every pending chunk in batches of the configured size", async () => {
    const repo = new FakeRepository(makeChunks(70), 4);
    const provider = new FakeEmbeddingProvider();
    const summary = await service(repo, provider, { batchSize: 32, concurrency: 1 }).embedPendingChunks();

    expect(summary).toMatchObject({ pending: 70, embedded: 70, failed: [], batches: 3, skippedSuperseded: 4 });
    expect(provider.calls.map((c) => c.texts.length)).toEqual([32, 32, 6]);
    expect(provider.calls.every((c) => c.task === "document")).toBe(true);
    expect(repo.stored.size).toBe(70);
  });

  it("counts embeddings correctly when batches run concurrently (regression: lost updates)", async () => {
    const repo = new FakeRepository(makeChunks(64));
    const provider = new FakeEmbeddingProvider({ onEmbed: () => new Promise((r) => setTimeout(r, 5)) });
    const summary = await service(repo, provider, { batchSize: 8, concurrency: 4 }).embedPendingChunks();
    expect(summary.embedded).toBe(64);
    expect(repo.stored.size).toBe(64);
  });

  it("never exceeds the configured concurrency, and does use it", async () => {
    const repo = new FakeRepository(makeChunks(60));
    const provider = new FakeEmbeddingProvider({ onEmbed: () => new Promise((r) => setTimeout(r, 10)) });
    await service(repo, provider, { batchSize: 5, concurrency: 3 }).embedPendingChunks();
    expect(provider.maxInFlight).toBe(3);
  });

  it("embeds title and section context with the chunk text, leaving the stored content alone", async () => {
    const repo = new FakeRepository([
      { id: "a", content: "24 days of leave", sectionPath: "Annual Leave", documentTitle: "Leave Policy" },
    ]);
    const provider = new FakeEmbeddingProvider();
    await service(repo, provider).embedPendingChunks();
    expect(provider.calls[0]?.texts[0]).toBe("Leave Policy > Annual Leave\n\n24 days of leave");
    expect(buildEmbeddingText(repo.chunks[0] as PendingChunk)).toBe(provider.calls[0]?.texts[0]);
  });

  it("is idempotent: a second run embeds nothing and calls no provider", async () => {
    const repo = new FakeRepository(makeChunks(10));
    const provider = new FakeEmbeddingProvider();
    await service(repo, provider).embedPendingChunks();
    const callsAfterFirst = provider.calls.length;
    const second = await service(repo, provider).embedPendingChunks();
    expect(second).toMatchObject({ pending: 0, embedded: 0, batches: 0 });
    expect(provider.calls).toHaveLength(callsAfterFirst);
  });

  it("never stores an invalid embedding (wrong dimensions) and reports the chunk as failed", async () => {
    const repo = new FakeRepository(makeChunks(3));
    const provider = new FakeEmbeddingProvider({ vectors: (texts) => texts.map(() => new Array(100).fill(0.1)) });
    const summary = await service(repo, provider).embedPendingChunks();
    expect(repo.stored.size).toBe(0);
    expect(summary.embedded).toBe(0);
    expect(summary.failed).toHaveLength(3);
    expect(summary.failed[0]?.reason).toMatch(/100 dimensions, expected 768/);
  });

  it("never stores NaN/Infinity vectors", async () => {
    const repo = new FakeRepository(makeChunks(1));
    const bad = new Array<number>(DIMS).fill(0.1);
    bad[3] = Number.NaN;
    const summary = await service(repo, new FakeEmbeddingProvider({ vectors: () => [bad] })).embedPendingChunks();
    expect(repo.stored.size).toBe(0);
    expect(summary.failed).toHaveLength(1);
  });

  it("refuses a provider whose dimensions cannot fit the database column", () => {
    expect(() => service(new FakeRepository([]), new FakeEmbeddingProvider({ dimensions: 1024 }))).toThrow(
      /1024 dimensions/,
    );
  });

  describe("failure handling and resume", () => {
    it("isolates a bad chunk: only that chunk fails, the rest of its batch is stored", async () => {
      const chunks = makeChunks(6);
      const bad = chunks[2] as PendingChunk;
      const repo = new FakeRepository(chunks);
      const provider = new FakeEmbeddingProvider({
        onEmbed: (texts) => {
          if (texts.some((t) => t.includes(bad.content))) {
            throw new EmbeddingError("the input length exceeds the context length", false);
          }
        },
      });
      const summary = await service(repo, provider, { batchSize: 6, concurrency: 1 }).embedPendingChunks();
      expect(summary.embedded).toBe(5);
      expect(summary.failed).toEqual([{ chunkId: bad.id, reason: "the input length exceeds the context length" }]);
      expect(repo.stored.has(bad.id)).toBe(false);
    });

    it("does not isolate retryable failures (e.g. Ollama down): the whole batch is left pending", async () => {
      const repo = new FakeRepository(makeChunks(8));
      const provider = new FakeEmbeddingProvider({
        onEmbed: () => {
          throw new EmbeddingError("could not reach Ollama", true);
        },
      });
      const summary = await service(repo, provider, { batchSize: 8, concurrency: 1 }).embedPendingChunks();
      expect(provider.calls).toHaveLength(1); // no per-chunk retries
      expect(summary.failed).toHaveLength(8);
      expect(repo.stored.size).toBe(0);
    });

    it("stops early after repeated failed batches instead of hammering a dead provider", async () => {
      const repo = new FakeRepository(makeChunks(100));
      const provider = new FakeEmbeddingProvider({
        onEmbed: () => {
          throw new EmbeddingError("could not reach Ollama", true);
        },
      });
      const log = logger();
      await service(repo, provider, { batchSize: 5, concurrency: 1, logger: log }).embedPendingChunks();
      expect(provider.calls).toHaveLength(3);
      expect(JSON.stringify(log.entries)).toMatch(/consecutiveFailures/);
    });

    it("resumes after a failure without re-embedding what was already stored", async () => {
      const chunks = makeChunks(12);
      const repo = new FakeRepository(chunks);
      let batchNumber = 0;
      const flaky = new FakeEmbeddingProvider({
        onEmbed: () => {
          if (++batchNumber === 2) throw new EmbeddingError("temporary outage", true);
        },
      });
      const first = await service(repo, flaky, { batchSize: 4, concurrency: 1 }).embedPendingChunks();
      expect(first.embedded).toBe(8);
      expect(first.failed).toHaveLength(4);
      const alreadyStored = new Set(repo.stored.keys());

      const healthy = new FakeEmbeddingProvider();
      const second = await service(repo, healthy, { batchSize: 4, concurrency: 1 }).embedPendingChunks();
      expect(second).toMatchObject({ pending: 4, embedded: 4, failed: [] });
      expect(healthy.calls.flatMap((c) => c.texts)).toHaveLength(4);
      for (const id of alreadyStored) expect(repo.stored.get(id)).toBeDefined();
      expect(repo.stored.size).toBe(12);
    });

    it("logs failures with chunk ids but never chunk content", async () => {
      const secret = "CONFIDENTIAL-SALARY-DATA";
      const repo = new FakeRepository([{ id: "c1", content: secret, sectionPath: "Pay", documentTitle: "Salary" }]);
      const provider = new FakeEmbeddingProvider({
        onEmbed: () => {
          throw new EmbeddingError("Ollama returned HTTP 500", true);
        },
      });
      const log = logger();
      await service(repo, provider, { logger: log }).embedPendingChunks();
      const logged = JSON.stringify(log.entries);
      expect(logged).toContain("c1");
      expect(logged).not.toContain(secret);
    });
  });
});

describe("EmbeddingService.embedQuery", () => {
  it("embeds with the query task and returns one validated vector", async () => {
    const provider = new FakeEmbeddingProvider({ vectors: () => [topicVector(1)] });
    const vector = await service(new FakeRepository([]), provider).embedQuery("how many days?");
    expect(provider.calls).toEqual([{ texts: ["how many days?"], task: "query" }]);
    expect(vector).toHaveLength(DIMS);
  });

  it("throws if the provider returns an invalid vector", async () => {
    const provider = new FakeEmbeddingProvider({ vectors: () => [[1, 2, 3]] });
    await expect(service(new FakeRepository([]), provider).embedQuery("q")).rejects.toThrow(/dimensions/);
  });

  it("propagates provider failures", async () => {
    const provider = new FakeEmbeddingProvider({
      onEmbed: () => {
        throw new EmbeddingError("down", true);
      },
    });
    await expect(service(new FakeRepository([]), provider).embedQuery("q")).rejects.toThrow("down");
  });
});

