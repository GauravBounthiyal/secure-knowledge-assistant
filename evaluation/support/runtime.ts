import { createAuthServices, type AuthServices } from "../../src/auth/create-auth-services.js";
import type { AuthContext } from "../../src/auth/api-key.types.js";
import type { AppConfig } from "../../src/config/index.js";
import { createDatabase, type Database } from "../../src/database/pool.js";
import { createKnowledgeOperations, type KnowledgeServices } from "../../src/knowledge/create-knowledge-operations.js";
import type { Logger } from "../../src/shared/logger.js";
import { silentLogger } from "../../src/shared/logger.js";
import type { Team } from "../../src/shared/teams.js";
import { loadEvaluationConfig } from "../config.js";
import { EVAL_KEYS, type EvalKey } from "../fixtures/types.js";

const TEAM_OF: Record<EvalKey, Team> = { hr: "hr", finance: "finance", general: "all" };

export interface EvalRuntime extends KnowledgeServices {
  config: AppConfig;
  db: Database;
  auth: AuthServices;
  logger: Logger;
  /** Temporary API keys created for this run, authenticated through the real AuthenticationService. */
  keys: Record<EvalKey, { id: string; apiKey: string }>;
  /** The authenticated context (and its AccessScope) of each key: evaluation never mints a scope itself. */
  contexts: Record<EvalKey, AuthContext>;
  close(): Promise<void>;
}

export interface RuntimeOptions {
  config?: AppConfig;
  logger?: Logger;
  /** Keys are created only when needed (retrieval/security/agent). Chunking uses its own databases. */
  withKeys?: boolean;
}

/**
 * Real PostgreSQL, real embeddings (Ollama), real cross-encoder, real authentication. Creates
 * three short-lived API keys (hr, finance, general) and removes exactly those rows, by id, on
 * close. Audit rows written meanwhile are kept (the audit table has no foreign key to keys).
 */
export async function createRuntime(options: RuntimeOptions = {}): Promise<EvalRuntime> {
  const config = options.config ?? loadEvaluationConfig();
  const logger = options.logger ?? silentLogger;
  const db = createDatabase(config.databaseUrl);
  const auth = createAuthServices(db, logger);
  const services = createKnowledgeOperations(config, db, auth.audit, logger);

  const keys = {} as EvalRuntime["keys"];
  const contexts = {} as EvalRuntime["contexts"];
  const created: string[] = [];
  try {
    await assertIndexReady(db);
    for (const key of EVAL_KEYS) {
      const made = await auth.apiKeys.create(TEAM_OF[key]);
      created.push(made.id);
      keys[key] = { id: made.id, apiKey: made.apiKey };
      contexts[key] = await auth.authentication.authenticate(made.apiKey);
    }
  } catch (error) {
    await cleanup(db, created);
    await services.knowledge.close();
    await db.close();
    throw error;
  }

  return {
    ...services, config, db, auth, logger, keys, contexts,
    async close() {
      await cleanup(db, created);
      await services.knowledge.close();
      await db.close();
    },
  };
}

async function cleanup(db: Database, keyIds: string[]): Promise<void> {
  for (const id of keyIds) await db.query("DELETE FROM api_keys WHERE id = $1", [id]);
}

/** Fails loudly when the index is empty, so an evaluation never "passes" against no data. */
export async function assertIndexReady(db: Database): Promise<void> {
  const { rows } = await db.query<{ documents: string; chunks: string; embedded: string }>(
    `SELECT (SELECT count(*) FROM documents WHERE is_current) AS documents,
            (SELECT count(*) FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE d.is_current) AS chunks,
            (SELECT count(*) FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE d.is_current AND c.embedding IS NOT NULL) AS embedded`,
  );
  const row = rows[0];
  if (!row || Number(row.documents) === 0 || Number(row.chunks) === 0 || row.chunks !== row.embedded) {
    throw new Error("The knowledge index is empty or not fully embedded. Run `npm run ingest` and `npm run embed` first.");
  }
}

/** doc_id -> owning team, read from the database (independent of retrieval). */
export async function documentTeams(db: Database): Promise<Map<string, Team>> {
  const { rows } = await db.query<{ doc_id: string; team: Team }>("SELECT DISTINCT doc_id, team FROM documents");
  return new Map(rows.map((r) => [r.doc_id, r.team]));
}
