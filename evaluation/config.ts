import { join } from "node:path";
import { loadConfig, type AppConfig } from "../src/config/index.js";

export const EVALUATION_DIR = import.meta.dirname;
export const PROJECT_ROOT = join(EVALUATION_DIR, "..");
export const RESULTS_DIR = join(EVALUATION_DIR, "reports", "results");
export const REPORT_PATH = join(EVALUATION_DIR, "reports", "final-evaluation-report.md");
export const FINAL_JSON_PATH = join(EVALUATION_DIR, "reports", "final-evaluation-results.json");

/** The files each runner writes (machine-readable). The report reads these and nothing else. */
export const RESULT_FILES = {
  dataset: "dataset.json",
  retrieval: "retrieval.json",
  calibration: "calibration.json",
  sources: "sources.json",
  security: "security.json",
  audit: "audit.json",
  agentOffline: "agent-offline.json",
  agentLive: "agent-live.json",
  adversarial: "agent-adversarial.json",
  chunking: "chunking.json",
} as const;

/**
 * Evaluation configuration = the application's own configuration (same environment variables),
 * so the evaluation measures exactly what would be deployed. It needs a database URL and never
 * needs LLM credentials: those are read only by the live agent run.
 */
export function loadEvaluationConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return loadConfig({ ...env, NODE_ENV: env["NODE_ENV"] ?? "development" });
}

/** What a result file records about the system it measured. Never contains a secret. */
export interface RunMetadata {
  timestamp: string;
  node: string;
  answerKeySha256: string;
  embeddingModel: string;
  embeddingDimensions: number;
  reranker: { provider: string; model: string };
  retrieval: AppConfig["retrieval"];
  /** The chunking settings of the production index (the experiment records its own). */
  chunking: AppConfig["ingestion"]["chunking"];
  relevanceThreshold: number;
  claimVerification: boolean;
}

export function runMetadata(config: AppConfig, answerKeySha256: string): RunMetadata {
  return {
    timestamp: new Date().toISOString(),
    node: process.version,
    answerKeySha256,
    embeddingModel: config.embedding.model,
    embeddingDimensions: config.embedding.dimensions,
    reranker: { provider: config.reranker.provider, model: config.reranker.model },
    retrieval: config.retrieval,
    chunking: config.ingestion.chunking,
    relevanceThreshold: config.agent.minRelevanceScore,
    claimVerification: config.agent.verifyClaims,
  };
}
