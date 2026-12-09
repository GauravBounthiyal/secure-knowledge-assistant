import { parseArgs } from "node:util";
import { AuthenticationError, createAuthServices } from "../../auth/index.js";
import { loadConfig } from "../../config/index.js";
import { createDatabase } from "../../database/pool.js";
import { createKnowledgeService } from "../create-knowledge-service.js";

/**
 * DEVELOPMENT-ONLY command:
 *   SKA_API_KEY=<api key> npm run retrieve -- "How many days of annual leave do employees get?"
 *
 * The team comes from the API key, exactly as it will for REST and MCP: there is no way to
 * name a team on the command line. The key is read from the environment (not an argument)
 * so it does not end up in shell history or process listings. Create keys with
 * `npm run keys:create`. The command refuses to run when NODE_ENV=production.
 */
async function main(): Promise<number> {
  const config = loadConfig();
  if (config.nodeEnv === "production") {
    console.error("The retrieve command is for development only and is disabled when NODE_ENV=production.");
    return 1;
  }

  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      limit: { type: "string" },
      debug: { type: "boolean", default: false },
    },
  });

  const query = positionals.join(" ").trim();
  const apiKey = process.env["SKA_API_KEY"];
  if (!query || !apiKey) {
    console.error('Usage: SKA_API_KEY=<api key> npm run retrieve -- "<question>" [--limit N] [--debug]');
    return 2;
  }

  const limit = values.limit === undefined ? undefined : Number(values.limit);
  const db = createDatabase(config.databaseUrl);
  const knowledge = createKnowledgeService(config, db);
  try {
    const { authentication } = createAuthServices(db);
    let context;
    try {
      context = await authentication.authenticate(apiKey);
    } catch (error) {
      console.error(error instanceof AuthenticationError ? error.message : "Authentication is unavailable.");
      return 1;
    }

    const started = Date.now();
    const { results, candidatesReranked } = await knowledge.searchKnowledge({
      query,
      scope: context.scope,
      ...(limit === undefined ? {} : { limit }),
    });

    console.log(`Query: ${query}`);
    console.log(`Team: ${context.team}   Candidates reranked: ${candidatesReranked}   Time: ${Date.now() - started} ms\n`);
    if (results.length === 0) console.log("No results.");

    results.forEach((result, index) => {
      console.log(`#${index + 1}  score ${result.relevanceScore.toFixed(2)}`);
      console.log(`    Document: ${result.documentTitle} (${result.docId}) v${result.version}`);
      console.log(`    Section:  ${result.sectionPath}`);
      console.log(`    Chunk:    ${result.chunkId}`);
      if (values.debug) {
        const r = result.retrieval;
        console.log(
          `    Retrieval: vector rank ${r.vectorRank ?? "-"}, keyword rank ${r.keywordRank ?? "-"}, ` +
            `RRF ${r.fusedScore.toFixed(4)}, position before rerank ${r.rankBeforeRerank}`,
        );
      }
      console.log(`    Preview:  ${preview(result.content)}\n`);
    });
    return 0;
  } finally {
    await knowledge.close();
    await db.close();
  }
}

function preview(content: string): string {
  const flat = content.replace(/\s+/g, " ").trim();
  return flat.length > 220 ? `${flat.slice(0, 220)}...` : flat;
}

// Set exitCode and let the event loop drain instead of calling process.exit(): forcing exit
// while ONNX Runtime's native threads are alive can abort with "mutex lock failed".
main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  },
);
