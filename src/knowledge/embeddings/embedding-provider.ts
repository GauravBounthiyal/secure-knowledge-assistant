import type { AppConfig } from "../../config/index.js";
import { OllamaEmbeddingProvider } from "./ollama-embedding.provider.js";
import type { EmbeddingProvider } from "./embedding.types.js";

export { NOMIC_TASK_PREFIXES, assertValidEmbeddings } from "./embedding.types.js";

/** Builds the configured provider. Add new providers here and to EMBEDDING_PROVIDER in config. */
export function createEmbeddingProvider(config: AppConfig["embedding"]): EmbeddingProvider {
  switch (config.provider) {
    case "ollama":
      return new OllamaEmbeddingProvider({
        baseUrl: config.ollamaBaseUrl,
        model: config.model,
        dimensions: config.dimensions,
        timeoutMs: config.timeoutMs,
        maxRetries: config.maxRetries,
      });
  }
}
