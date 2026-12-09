import { resolve } from "node:path";
import { z } from "zod";

/**
 * Must match the vector(N) column in document_chunks (see migration 004).
 * Changing it requires a new migration, so it is enforced here rather than configurable.
 */
export const EMBEDDING_DIMENSIONS = 768;

const envObjectSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z
    .string()
    .min(1, "DATABASE_URL is required")
    .refine((value) => /^postgres(ql)?:\/\//.test(value), {
      message: "DATABASE_URL must be a postgres:// or postgresql:// URL",
    }),
  EMBEDDING_PROVIDER: z.enum(["ollama"]).default("ollama"),
  EMBEDDING_MODEL: z.string().min(1).default("nomic-embed-text"),
  EMBEDDING_DIMENSIONS: z.coerce
    .number()
    .int()
    .default(EMBEDDING_DIMENSIONS)
    .refine((value) => value === EMBEDDING_DIMENSIONS, {
      message: `EMBEDDING_DIMENSIONS must be ${EMBEDDING_DIMENSIONS} to match the document_chunks.embedding column`,
    }),
  OLLAMA_BASE_URL: z.url().default("http://localhost:11434"),
  EMBEDDING_BATCH_SIZE: z.coerce.number().int().min(1).max(128).default(32),
  EMBEDDING_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
  EMBEDDING_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),
  EMBEDDING_MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(3),
  RETRIEVAL_VECTOR_CANDIDATES: z.coerce.number().int().min(1).max(200).default(20),
  RETRIEVAL_KEYWORD_CANDIDATES: z.coerce.number().int().min(1).max(200).default(20),
  RETRIEVAL_MERGED_CANDIDATES: z.coerce.number().int().min(1).max(200).default(30),
  RETRIEVAL_FINAL_RESULTS: z.coerce.number().int().min(1).max(50).default(5),
  RETRIEVAL_RRF_K: z.coerce.number().int().min(1).max(1000).default(60),
  RERANKER_PROVIDER: z.enum(["cross-encoder"]).default("cross-encoder"),
  RERANKER_MODEL: z.string().min(1).default("Xenova/ms-marco-MiniLM-L-6-v2"),
  RERANKER_CACHE_DIR: z.string().min(1).default(".cache/models"),
  SAMPLE_DOCS_DIR: z.string().min(1).default("sample_docs"),
  CHUNKING_STRATEGY: z.enum(["auto", "chapter", "subsection"]).default("auto"),
  CHUNK_MAX_CHARS: z.coerce.number().int().min(200).max(20_000).default(4000),
  CHUNK_OVERLAP_CHARS: z.coerce.number().int().min(0).default(400),
  CHUNK_AUTO_MIN_WORDS: z.coerce.number().int().min(1).default(2000),
  // --- LLM (query analysis, evidence assessment, answer generation) ---
  // LLM_MODEL and GEMINI_API_KEY are validated when the provider is created (server start), not
  // here, so the ingestion and key-management CLIs run without LLM credentials.
  LLM_PROVIDER: z.enum(["gemini"]).default("gemini"),
  LLM_MODEL: z.string().min(1).optional(),
  GEMINI_API_KEY: z.string().min(1).optional(),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),
  LLM_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  LLM_RETRY_BASE_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(500),
  LLM_RETRY_MAX_DELAY_MS: z.coerce.number().int().min(0).max(120_000).default(8000),
  LLM_TEMPERATURE: z.coerce.number().min(0).max(2).default(0),
  // Gemini "thinking" tokens count towards this limit, so it is generous.
  LLM_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(64).max(65_536).default(4096),
  // --- Agent ---
  AGENT_MIN_RELEVANCE_SCORE: z.coerce.number().default(0),
  AGENT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(90_000),
  AGENT_VERIFY_CLAIMS: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
});

const envSchema = envObjectSchema
  .refine((env) => env.CHUNK_OVERLAP_CHARS < env.CHUNK_MAX_CHARS, {
    path: ["CHUNK_OVERLAP_CHARS"],
    message: "CHUNK_OVERLAP_CHARS must be smaller than CHUNK_MAX_CHARS",
  })
  .refine((env) => env.RETRIEVAL_FINAL_RESULTS <= env.RETRIEVAL_MERGED_CANDIDATES, {
    path: ["RETRIEVAL_FINAL_RESULTS"],
    message: "RETRIEVAL_FINAL_RESULTS must not exceed RETRIEVAL_MERGED_CANDIDATES",
  })
  .refine((env) => env.LLM_RETRY_BASE_DELAY_MS <= env.LLM_RETRY_MAX_DELAY_MS, {
    path: ["LLM_RETRY_BASE_DELAY_MS"],
    message: "LLM_RETRY_BASE_DELAY_MS must not exceed LLM_RETRY_MAX_DELAY_MS",
  });

/** Provider-neutral LLM settings. Provider-specific secrets live under their own key. */
export interface LlmConfig {
  provider: "gemini";
  /** Required to create a provider; deliberately has no default (model names and quotas change). */
  model: string | undefined;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  temperature: number;
  maxOutputTokens: number;
  /** Holds a secret: never log or serialize this object. */
  gemini: { apiKey: string | undefined };
}

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  databaseUrl: string;
  embedding: {
    provider: "ollama";
    model: string;
    dimensions: number;
    ollamaBaseUrl: string;
    batchSize: number;
    concurrency: number;
    timeoutMs: number;
    maxRetries: number;
  };
  retrieval: {
    vectorCandidates: number;
    keywordCandidates: number;
    mergedCandidates: number;
    finalResults: number;
    rrfK: number;
  };
  reranker: {
    provider: "cross-encoder";
    model: string;
    /** Absolute path where downloaded model files are cached. */
    cacheDir: string;
  };
  ingestion: {
    /** Absolute path. Fixed by configuration; never taken from request input. */
    sampleDocsDir: string;
    chunking: {
      strategy: "auto" | "chapter" | "subsection";
      maxChunkChars: number;
      chunkOverlapChars: number;
      autoSubsectionMinWords: number;
    };
  };
  llm: LlmConfig;
  agent: {
    /**
     * Passages the cross-encoder scores below this are never shown to the LLM. A necessary
     * condition for evidence, not a sufficient one (see README, "Relevance policy").
     */
    minRelevanceScore: number;
    /** Deadline for one whole question, across all LLM calls and retrievals. */
    timeoutMs: number;
    /** Judge every claim against its cited passages with one extra model call (see README). */
    verifyClaims: boolean;
  };
}

/**
 * Parses and validates environment variables. Takes the env as a parameter so it
 * is trivially testable. Error messages list variable names only, never values,
 * so secrets such as DATABASE_URL cannot leak into logs.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // Treat empty strings (e.g. `PORT=` in a .env file) as unset.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
  const result = envSchema.safeParse(cleaned);

  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }

  const parsed = result.data;
  return {
    nodeEnv: parsed.NODE_ENV,
    host: parsed.HOST,
    port: parsed.PORT,
    databaseUrl: parsed.DATABASE_URL,
    embedding: {
      provider: parsed.EMBEDDING_PROVIDER,
      model: parsed.EMBEDDING_MODEL,
      dimensions: parsed.EMBEDDING_DIMENSIONS,
      ollamaBaseUrl: parsed.OLLAMA_BASE_URL,
      batchSize: parsed.EMBEDDING_BATCH_SIZE,
      concurrency: parsed.EMBEDDING_CONCURRENCY,
      timeoutMs: parsed.EMBEDDING_TIMEOUT_MS,
      maxRetries: parsed.EMBEDDING_MAX_RETRIES,
    },
    retrieval: {
      vectorCandidates: parsed.RETRIEVAL_VECTOR_CANDIDATES,
      keywordCandidates: parsed.RETRIEVAL_KEYWORD_CANDIDATES,
      mergedCandidates: parsed.RETRIEVAL_MERGED_CANDIDATES,
      finalResults: parsed.RETRIEVAL_FINAL_RESULTS,
      rrfK: parsed.RETRIEVAL_RRF_K,
    },
    reranker: {
      provider: parsed.RERANKER_PROVIDER,
      model: parsed.RERANKER_MODEL,
      cacheDir: resolve(parsed.RERANKER_CACHE_DIR),
    },
    ingestion: {
      sampleDocsDir: resolve(parsed.SAMPLE_DOCS_DIR),
      chunking: {
        strategy: parsed.CHUNKING_STRATEGY,
        maxChunkChars: parsed.CHUNK_MAX_CHARS,
        chunkOverlapChars: parsed.CHUNK_OVERLAP_CHARS,
        autoSubsectionMinWords: parsed.CHUNK_AUTO_MIN_WORDS,
      },
    },
    llm: {
      provider: parsed.LLM_PROVIDER,
      model: parsed.LLM_MODEL,
      timeoutMs: parsed.LLM_TIMEOUT_MS,
      maxRetries: parsed.LLM_MAX_RETRIES,
      retryBaseDelayMs: parsed.LLM_RETRY_BASE_DELAY_MS,
      retryMaxDelayMs: parsed.LLM_RETRY_MAX_DELAY_MS,
      temperature: parsed.LLM_TEMPERATURE,
      maxOutputTokens: parsed.LLM_MAX_OUTPUT_TOKENS,
      gemini: { apiKey: parsed.GEMINI_API_KEY },
    },
    agent: {
      minRelevanceScore: parsed.AGENT_MIN_RELEVANCE_SCORE,
      timeoutMs: parsed.AGENT_TIMEOUT_MS,
      verifyClaims: parsed.AGENT_VERIFY_CLAIMS,
    },
  };
}
