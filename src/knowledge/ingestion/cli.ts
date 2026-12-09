import { loadConfig } from "../../config/index.js";
import { createDatabase } from "../../database/pool.js";
import { createDocumentRepository } from "../../database/repositories/document.repository.js";
import { IngestionService } from "./ingestion.service.js";
import type { IngestionSummary, RejectedFile } from "./ingestion.types.js";

/**
 * `npm run ingest`. Takes no arguments on purpose: the documents directory comes
 * from configuration (SAMPLE_DOCS_DIR), never from the command line.
 */
async function main(): Promise<number> {
  const config = loadConfig();
  const db = createDatabase(config.databaseUrl);

  try {
    const service = new IngestionService({
      db,
      repository: createDocumentRepository(),
      documentsDir: config.ingestion.sampleDocsDir,
      chunking: config.ingestion.chunking,
    });
    const summary = await service.ingestAll();
    printSummary(summary);
    return summary.rejected.length > 0 || summary.failed.length > 0 ? 1 : 0;
  } finally {
    await db.close();
  }
}

function printSummary(summary: IngestionSummary): void {
  const lines = [
    `Documents discovered: ${summary.discovered}`,
    `Documents blocked by allow-list: ${summary.blocked.length}`,
    `Documents validated: ${summary.validated}`,
    `Documents added: ${summary.added}`,
    `Documents updated: ${summary.updated}`,
    `Documents unchanged: ${summary.unchanged}`,
    `Chunks created: ${summary.chunksCreated}`,
    `Documents rejected: ${summary.rejected.length}`,
    `Documents failed to persist: ${summary.failed.length}`,
  ];
  console.log(lines.join("\n"));

  const detail = (title: string, items: RejectedFile[]): void => {
    if (items.length === 0) return;
    console.log(`\n${title}:`);
    for (const item of items) {
      console.log(`  - ${item.file}`);
      for (const reason of item.reasons) console.log(`      ${reason}`);
    }
  };
  detail("Blocked files", summary.blocked);
  detail("Rejected documents", summary.rejected);
  detail("Failed documents", summary.failed);

  if (summary.warnings.length > 0) {
    console.log("\nWarnings:");
    for (const warning of summary.warnings) console.log(`  - ${warning}`);
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
