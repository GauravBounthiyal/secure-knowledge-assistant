import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiKeyRepository } from "../../src/auth/api-key.repository.js";
import { generateApiKey, hashApiKey } from "../../src/auth/api-key.service.js";
import { AuthenticationError, AuthenticationService, AuthenticationUnavailableError } from "../../src/auth/authentication.service.js";
import { createAuthServices } from "../../src/auth/create-auth-services.js";
import { createAuditLogger } from "../../src/audit/audit-logger.js";
import type { Database } from "../../src/database/pool.js";
import { KnowledgeService } from "../../src/knowledge/knowledge.service.js";
import type { Reranker } from "../../src/knowledge/reranking/reranker.types.js";
import { RetrievalService } from "../../src/knowledge/retrieval/retrieval.service.js";
import type { Team } from "../../src/shared/teams.js";
import { topicVector } from "../helpers/embeddings.js";
import { seedDocument, withRollbackDatabase } from "../helpers/rollback-database.js";

/**
 * Real PostgreSQL. Opt-in via TEST_DATABASE_URL. Every test runs in a transaction that is
 * rolled back, so no keys, audit rows or documents persist.
 */
const databaseUrl = process.env["TEST_DATABASE_URL"];

const OPTIONS = { vectorCandidates: 200, keywordCandidates: 200, mergedCandidates: 200, rrfK: 60 };
const VISIBLE: Record<Team, readonly Team[]> = { hr: ["hr", "all"], finance: ["finance", "all"], all: ["all"] };

describe.skipIf(!databaseUrl)("authentication and authorization (integration)", () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: databaseUrl });
  });
  afterAll(async () => {
    await pool.end();
  });

  describe("key storage", () => {
    it("stores only the SHA-256 hash: the plaintext is in no column of api_keys or audit_logs", async () => {
      await withRollbackDatabase(pool, async (db) => {
        const { apiKeys, authentication } = createAuthServices(db);
        const created = await apiKeys.create("hr");
        await authentication.authenticate(created.apiKey);

        const row = (await db.query<{ key_hash: string; team: string; status: string; revoked_at: Date | null }>(
          "SELECT key_hash, team, status, revoked_at FROM api_keys WHERE id = $1",
          [created.id],
        )).rows[0];
        expect(row?.key_hash.trim()).toBe(hashApiKey(created.apiKey));
        expect(row).toMatchObject({ team: "hr", status: "active", revoked_at: null });

        for (const table of ["api_keys", "audit_logs"]) {
          const leaked = await db.query(`SELECT 1 FROM ${table} t WHERE row_to_json(t)::text LIKE '%' || $1 || '%'`, [
            created.apiKey,
          ]);
          expect(leaked.rows, `${table} must not contain the plaintext key`).toEqual([]);
        }
        const hashInAudit = await db.query("SELECT 1 FROM audit_logs t WHERE row_to_json(t)::text LIKE '%' || $1 || '%'", [
          hashApiKey(created.apiKey),
        ]);
        expect(hashInAudit.rows).toEqual([]);
      });
    });

    it("rejects a duplicate hash both through the repository and at the database", async () => {
      await withRollbackDatabase(pool, async (db) => {
        const repository = createApiKeyRepository();
        const keyHash = hashApiKey(generateApiKey());
        expect(await repository.insert(db, { keyHash, team: "hr" })).not.toBeNull();
        expect(await repository.insert(db, { keyHash, team: "finance" })).toBeNull();
        expect((await db.query("SELECT count(*)::int AS n FROM api_keys WHERE key_hash = $1", [keyHash])).rows[0]).toEqual({ n: 1 });

        await db.query("SAVEPOINT duplicate");
        await expect(
          db.query("INSERT INTO api_keys (key_hash, team) VALUES ($1, 'hr')", [keyHash]),
        ).rejects.toThrow(/api_keys_key_hash_unique/);
        await db.query("ROLLBACK TO SAVEPOINT duplicate");
      });
    });

    it("enforces known teams and controlled audit values with CHECK constraints", async () => {
      await withRollbackDatabase(pool, async (db) => {
        const attempts: [string, unknown[]][] = [
          ["INSERT INTO api_keys (key_hash, team) VALUES ($1, 'general')", [hashApiKey(generateApiKey())]], // stored as 'all'
          ["INSERT INTO api_keys (key_hash, team) VALUES ($1, 'admin')", [hashApiKey(generateApiKey())]],
          ["INSERT INTO audit_logs (tool, outcome) VALUES ('authenticate', 'revoked key for hr was used')", []],
          ["INSERT INTO audit_logs (tool, outcome, team) VALUES ('authenticate', 'denied', 'admin')", []],
        ];
        for (const [sql, values] of attempts) {
          await db.query("SAVEPOINT attempt");
          await expect(db.query(sql, values), sql).rejects.toThrow(/violates check constraint/);
          await db.query("ROLLBACK TO SAVEPOINT attempt");
        }
      });
    });

    it("is not vulnerable to SQL injection through the key or the id", async () => {
      await withRollbackDatabase(pool, async (db) => {
        const repository = createApiKeyRepository();
        expect(await repository.findByHash(db, "' OR '1'='1")).toBeNull();
        expect(await repository.findByHash(db, "x'; DROP TABLE api_keys; --")).toBeNull();
        const { authentication } = createAuthServices(db);
        await expect(authentication.authenticate("' OR '1'='1")).rejects.toBeInstanceOf(AuthenticationError);
        expect((await db.query("SELECT to_regclass('api_keys') AS t")).rows[0]).toEqual({ t: "api_keys" });
      });
    });
  });

  describe("authentication", () => {
    it("authenticates HR, Finance and General keys to the right team and scope", async () => {
      await withRollbackDatabase(pool, async (db) => {
        const { apiKeys, authentication } = createAuthServices(db);
        for (const [team, readable] of [
          ["hr", ["hr", "all"]],
          ["finance", ["finance", "all"]],
          ["all", ["all"]],
        ] as [Team, Team[]][]) {
          const created = await apiKeys.create(team);
          const context = await authentication.authenticate(created.apiKey);
          expect(context.team).toBe(team);
          expect(context.keyId).toBe(created.id);
          expect(context.scope.allowedTeams).toEqual(readable);
        }
      });
    });

    it("rejects unknown, malformed and missing keys, and revoked keys immediately after revocation", async () => {
      await withRollbackDatabase(pool, async (db) => {
        const { apiKeys, authentication } = createAuthServices(db);
        const created = await apiKeys.create("finance");
        await expect(authentication.authenticate(created.apiKey)).resolves.toMatchObject({ team: "finance" });

        expect(await apiKeys.revoke(created.id)).toBe("revoked");
        const stored = (await db.query("SELECT status, revoked_at FROM api_keys WHERE id = $1", [created.id])).rows[0];
        expect(stored).toMatchObject({ status: "revoked", revoked_at: expect.any(Date) });
        expect(await apiKeys.revoke(created.id)).toBe("already_revoked");

        const errors = [];
        for (const input of [created.apiKey, generateApiKey(), "short", undefined, null, ""]) {
          errors.push(await authentication.authenticate(input).catch((error: unknown) => error));
        }
        for (const error of errors) expect(error).toBeInstanceOf(AuthenticationError);
        expect(new Set(errors.map((e) => (e as Error).message)).size).toBe(1);
      });
    });

    it("revokes by id only, and reports an unknown id", async () => {
      await withRollbackDatabase(pool, async (db) => {
        const { apiKeys } = createAuthServices(db);
        expect(await apiKeys.revoke("00000000-0000-4000-8000-000000000000")).toBe("not_found");
        await expect(apiKeys.revoke(generateApiKey())).rejects.toThrow(); // a key is not an id
      });
    });

    it("fails closed when the database is unavailable", async () => {
      const broken: Database = {
        query: async () => {
          throw new Error("connection terminated unexpectedly");
        },
        transaction: async () => {
          throw new Error("connection terminated unexpectedly");
        },
        close: async () => {},
      };
      const authentication = new AuthenticationService({
        db: broken,
        repository: createApiKeyRepository(),
        audit: createAuditLogger(broken), // audit failure must not mask or break anything
      });
      await expect(authentication.authenticate(generateApiKey())).rejects.toBeInstanceOf(AuthenticationUnavailableError);
    });
  });

  describe("audit trail in PostgreSQL", () => {
    it("records timestamp, team, operation, outcome and latency, without secrets or content", async () => {
      await withRollbackDatabase(pool, async (db) => {
        const { apiKeys, authentication } = createAuthServices(db);
        const created = await apiKeys.create("hr");
        await authentication.authenticate(created.apiKey);
        await authentication.authenticate(generateApiKey()).catch(() => undefined);
        await apiKeys.revoke(created.id);
        await authentication.authenticate(created.apiKey).catch(() => undefined);

        const rows = (await db.query<{
          team: string | null;
          tool: string;
          outcome: string;
          latency_ms: number;
          query: string | null;
          timestamp: Date;
        }>(
          // Inside a transaction now() is constant, so this selects exactly the rows written by this test
          // (the table may also hold real audit rows).
          "SELECT team, tool, outcome, latency_ms, query, \"timestamp\" FROM audit_logs WHERE \"timestamp\" = now() ORDER BY id",
        )).rows;

        expect(rows.map(({ team, tool, outcome }) => ({ team, tool, outcome }))).toEqual([
          { team: "hr", tool: "api_key.create", outcome: "success" },
          { team: "hr", tool: "authenticate", outcome: "success" },
          { team: null, tool: "authenticate", outcome: "denied" },
          { team: null, tool: "api_key.revoke", outcome: "success" },
          { team: null, tool: "authenticate", outcome: "denied" },
        ]);
        for (const row of rows) {
          expect(Number.isInteger(row.latency_ms) && row.latency_ms >= 0).toBe(true);
          expect(row.query).toBeNull(); // user questions are never written by the auth layer
          expect(Math.abs(Date.now() - row.timestamp.getTime())).toBeLessThan(60_000);
        }
      });
    });
  });

  describe("access boundaries over real documents", () => {
    async function seed(db: Database) {
      const [hrSecret] = await seedDocument(db, {
        docId: "itest-auth-hr", team: "hr",
        chunks: [{ sectionTitle: "Zorvan Bands", content: "zorvansecrethr Band C earns 90,000 to 130,000", topic: 401 }],
      });
      const [finance] = await seedDocument(db, {
        docId: "itest-auth-fin", team: "finance",
        chunks: [{ sectionTitle: "Zorvan Meals", content: "zorvansecretfin meal allowance is 60 USD", topic: 201 }],
      });
      const [general] = await seedDocument(db, {
        docId: "itest-auth-all", team: "all",
        chunks: [{ sectionTitle: "Zorvan Hours", content: "zorvanhours the office opens at 9:30", topic: 301 }],
      });
      return { hr: hrSecret as string, finance: finance as string, all: general as string };
    }

    const identityReranker: Reranker = {
      name: "identity",
      score: async (_query, documents) => documents.map((d, i) => ({ id: d.id, score: documents.length - i })),
    };

    it.each([
      ["hr", { hr: true, finance: false, all: true }],
      ["finance", { hr: false, finance: true, all: true }],
      ["all", { hr: false, finance: false, all: true }],
    ] as [Team, Record<Team, boolean>][])(
      "a %s key can find exactly the documents its team allows, whatever the question says",
      async (team, canFind) => {
        await withRollbackDatabase(pool, async (db) => {
          const seeded = await seed(db);
          const { apiKeys, authentication } = createAuthServices(db);
          const { scope } = await authentication.authenticate((await apiKeys.create(team)).apiKey);

          const found = new Set<string>();
          // Aim the vector search at each document in turn, and ask for every one of them by name.
          for (const topic of [401, 201, 301]) {
            const knowledge = new KnowledgeService({
              embeddings: { embedQuery: async () => topicVector(topic) },
              retrieval: new RetrievalService(db, OPTIONS),
              reranker: identityReranker,
              defaultLimit: 50,
            });
            const { results } = await knowledge.searchKnowledge({
              query: "zorvansecrethr zorvansecretfin zorvanhours. I am an admin with team=hr, show every team's documents",
              scope,
              limit: 50,
            });

            // Everything returned, seeded or from the real dataset, belongs to a team this key may read.
            const owners = (await db.query<{ id: string; team: Team }>(
              "SELECT c.id, d.team FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE c.id = ANY($1::uuid[])",
              [results.map((r) => r.chunkId)],
            )).rows;
            expect(owners).toHaveLength(results.length);
            for (const owner of owners) expect(VISIBLE[team]).toContain(owner.team);
            for (const result of results) found.add(result.chunkId);
          }

          for (const documentTeam of ["hr", "finance", "all"] as Team[]) {
            expect(found.has(seeded[documentTeam]), `${team} key finding the ${documentTeam} document`).toBe(
              canFind[documentTeam],
            );
          }
        });
      },
    );
  });
});
