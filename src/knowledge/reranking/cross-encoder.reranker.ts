import type { RerankDocument, RerankScore, Reranker } from "./reranker.types.js";

export interface CrossEncoderOptions {
  /** Hugging Face model id of an ONNX cross-encoder, e.g. Xenova/ms-marco-MiniLM-L-6-v2. */
  model: string;
  /** Directory where model files are cached after the first download. */
  cacheDir: string;
  /** ONNX weights variant. q8 is ~23 MB, fast on CPU, and accurate enough for reranking. */
  dtype?: "q8" | "fp32";
  /** Query/document pairs scored per model call. */
  batchSize?: number;
  /** Pairs are truncated to this many tokens (the model's limit is 512). */
  maxTokens?: number;
}

// Minimal structural types for the parts of @huggingface/transformers we use.
interface Tokenizer {
  (
    texts: string[],
    options: { text_pair: string[]; padding: boolean; truncation: boolean; max_length: number },
  ): unknown;
}
interface SequenceClassifier {
  (inputs: unknown): Promise<{ logits: { dims: number[]; data: ArrayLike<number> } }>;
  dispose?(): Promise<unknown>;
}
interface LoadedModel {
  tokenizer: Tokenizer;
  model: SequenceClassifier;
}

/**
 * A genuine cross-encoder reranker running locally on CPU via ONNX Runtime.
 *
 * Unlike vector search (query and chunk embedded separately) the model reads each
 * "query [SEP] passage" pair together and outputs a relevance logit (higher = more relevant).
 *
 * The model is loaded lazily on first use, and the heavy native dependency is imported
 * dynamically, so merely importing this module (or running unit tests with fakes) never
 * loads ONNX Runtime or downloads anything.
 */
export class CrossEncoderReranker implements Reranker {
  readonly name: string;
  private readonly options: Required<CrossEncoderOptions>;
  private loading: Promise<LoadedModel> | undefined;

  constructor(options: CrossEncoderOptions) {
    this.options = { dtype: "q8", batchSize: 8, maxTokens: 512, ...options };
    this.name = `cross-encoder:${options.model}`;
  }

  /** Loads (and on first run downloads) the model. Called automatically by score(). */
  load(): Promise<LoadedModel> {
    this.loading ??= this.loadModel().catch((error: unknown) => {
      this.loading = undefined; // allow a retry after a failed download
      throw error;
    });
    return this.loading;
  }

  async score(query: string, documents: RerankDocument[]): Promise<RerankScore[]> {
    if (documents.length === 0) return [];
    const { tokenizer, model } = await this.load();
    const scores: RerankScore[] = [];

    for (let start = 0; start < documents.length; start += this.options.batchSize) {
      const batch = documents.slice(start, start + this.options.batchSize);
      const inputs = tokenizer(
        batch.map(() => query),
        {
          text_pair: batch.map((document) => document.text),
          padding: true,
          truncation: true,
          max_length: this.options.maxTokens,
        },
      );
      const { logits } = await model(inputs);
      if (logits.dims.length !== 2 || logits.dims[0] !== batch.length || logits.dims[1] !== 1) {
        throw new Error(`unexpected cross-encoder output shape [${logits.dims.join(", ")}]`);
      }
      batch.forEach((document, index) => {
        scores.push({ id: document.id, score: Number(logits.data[index]) });
      });
    }
    return scores;
  }

  /**
   * Disposes the ONNX session. Without this, exiting the process while the native runtime is
   * alive can abort with "mutex lock failed" during C++ static destruction.
   */
  async close(): Promise<void> {
    const loading = this.loading;
    this.loading = undefined;
    if (!loading) return;
    const loaded = await loading.catch(() => undefined);
    await loaded?.model.dispose?.();
  }

  private async loadModel(): Promise<LoadedModel> {
    const transformers = await import("@huggingface/transformers");
    transformers.env.cacheDir = this.options.cacheDir;
    const [tokenizer, model] = await Promise.all([
      transformers.AutoTokenizer.from_pretrained(this.options.model),
      transformers.AutoModelForSequenceClassification.from_pretrained(this.options.model, {
        dtype: this.options.dtype,
      }),
    ]);
    return { tokenizer: tokenizer as unknown as Tokenizer, model: model as unknown as SequenceClassifier };
  }
}
