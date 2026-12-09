import type {
  EmbeddingProvider,
  EmbeddingTask,
} from "../../src/knowledge/embeddings/embedding.types.js";

export const DIMS = 768;

/** Deterministic unit vector for a seed (mulberry32 noise): distinct seeds are near-orthogonal. */
export function topicVector(seed: number): number[] {
  let state = (seed + 1) * 0x9e3779b1;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5;
  };
  const vector = Array.from({ length: DIMS }, next);
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  return vector.map((v) => v / norm);
}

/** Deterministic embedding of arbitrary text (hashing trick), for pipeline tests. */
export function textVector(text: string): number[] {
  const vector = new Array<number>(DIMS).fill(0);
  for (const token of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    let hash = 2166136261;
    for (const char of token) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    vector[Math.abs(hash) % DIMS] = (vector[Math.abs(hash) % DIMS] ?? 0) + 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0)) || 1;
  return vector.map((v) => v / norm);
}

export interface FakeProviderOptions {
  /** Called for every request; may throw or delay. */
  onEmbed?: (texts: string[], task: EmbeddingTask) => Promise<void> | void;
  /** Overrides the returned vectors. */
  vectors?: (texts: string[], task: EmbeddingTask) => number[][];
  dimensions?: number;
}

export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly model = "fake-embed";
  readonly dimensions: number;
  readonly calls: { texts: string[]; task: EmbeddingTask }[] = [];
  inFlight = 0;
  maxInFlight = 0;

  constructor(private readonly options: FakeProviderOptions = {}) {
    this.dimensions = options.dimensions ?? DIMS;
  }

  async embed(texts: string[], task: EmbeddingTask): Promise<number[][]> {
    this.calls.push({ texts, task });
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await this.options.onEmbed?.(texts, task);
      return this.options.vectors ? this.options.vectors(texts, task) : texts.map(textVector);
    } finally {
      this.inFlight--;
    }
  }
}
