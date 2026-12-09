import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/app.js";
import type { AuthContext } from "../../src/auth/api-key.types.js";
import { generateApiKey, hashApiKey } from "../../src/auth/api-key.service.js";
import { createAuthServices } from "../../src/auth/create-auth-services.js";
import { loadConfig } from "../../src/config/index.js";
import { createSourceRepository } from "../../src/database/repositories/source.repository.js";
import type { Database } from "../../src/database/pool.js";
import { KnowledgeOperations } from "../../src/knowledge/knowledge-operations.js";
import { KnowledgeService } from "../../src/knowledge/knowledge.service.js";
import type { Reranker } from "../../src/knowledge/reranking/reranker.types.js";
import { RetrievalService } from "../../src/knowledge/retrieval/retrieval.service.js";
import { SourceService } from "../../src/knowledge/source.service.js";
import { createMcpServer } from "../../src/mcp/server.js";
import type { Team } from "../../src/shared/teams.js";
import { topicVector } from "../helpers/embeddings.js";
import { seedDocument, withRollbackDatabase } from "../helpers/rollback-database.js";

/**
 * MCP tools and POST /ask against real PostgreSQL (opt-in via TEST_DATABASE_URL). Authorization
 * SQL is NOT mocked: authentication, retrieval, source reads and audit all run for real. Every
 * test runs in a transaction that is rolled back.
 */
const databaseUrl = process.env["TEST_DATABASE_URL"];

const OPTIONS = { vectorCandidates: 200, keywordCandidates: 200, mergedCandidates: 200, rrfK: 60 };
const TEAMS: Team[] = ["hr", "finance", "all"];
const VISIBLE: Record<Team, readonly Team[]> = { hr: ["hr", "all"], finance: ["finance", "all"], all: ["all"] };
const config = loadConfig({ NODE_ENV: "test", DATABASE_URL: "postgres://user:secret@localhost:5432/db" });

/** Seeded document ids, by owning team. */
const SEEDED: Record<Team, string[]> = {
  hr: ["itest-mcp-leave", "itest-mcp-salary"],
  finance: ["itest-mcp-expense"],
  all: ["itest-mcp-hours"],
};
const ALL_SEEDED = Object.values(SEEDED).flat();

interface ToolResponse {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}

describe.skipIf(!databaseUrl)("MCP tools and /ask (integration, real PostgreSQL)", () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: databaseUrl });
  });
  afterAll(async () => {
    await pool.end();
  });

  async function seed(db: Database): Promise<void> {
    // HR: a superseded v1 and a current v2 of the same document, as with the real Leave Policy.
    await seedDocument(db, {
      docId: "itest-mcp-leave", title: "Zorvan Leave Policy", team: "hr", version: "1.0", isCurrent: false,
      chunks: [
        { sectionTitle: "Annual Leave", content: "## Annual Leave\n\nzmcpleave staff receive 20 days (OLD).", topic: 501 },
        { sectionTitle: "Legacy Rule", content: "## Legacy Rule\n\nzmcplegacy only existed in version one.", topic: 504 },
      ],
    });
    await seedDocument(db, {
      docId: "itest-mcp-leave", title: "Zorvan Leave Policy", team: "hr", version: "2.0",
      chunks: [
        { sectionTitle: "Annual Leave", content: "## Annual Leave\n\nzmcpleave staff receive 24 days.", topic: 501 },
        { sectionTitle: "77.1 Zorvan Carry-over", content: "### 77.1 Zorvan Carry-over\n\nzmcpcarry five days.", topic: 502, metadata: { sectionNumber: "77.1" } },
      ],
    });
    await seedDocument(db, {
      docId: "itest-mcp-salary", title: "Zorvan Salary Bands", team: "hr",
      chunks: [{ sectionTitle: "Band C", content: "## Band C\n\nzmcpsecrethr Band C earns 90,000 to 130,000.", topic: 503 }],
    });
    await seedDocument(db, {
      docId: "itest-mcp-expense", title: "Zorvan Expense Policy", team: "finance",
      chunks: [{ sectionTitle: "Meal Allowance", content: "## Meal Allowance\n\nzmcpsecretfin allowance is 60 USD.", topic: 601 }],
    });
    await seedDocument(db, {
      docId: "itest-mcp-hours", title: "Zorvan Office Hours", team: "all",
      chunks: [{ sectionTitle: "Office Hours", content: "## Office Hours\n\nzmcphours the office opens at 9:30.", topic: 701 }],
    });
  }

  const identityReranker: Reranker = {
    name: "identity",
    score: async (_query, documents) => documents.map((d, i) => ({ id: d.id, score: documents.length - i })),
  };

  /** The real services on `db`, with only the embedding model and cross-encoder replaced by fakes. */
  function services(db: Database, topic: { current: number } = { current: 501 }) {
    const auth = createAuthServices(db);
    const sources = new SourceService(db, createSourceRepository());
    const knowledge = new KnowledgeService({
      embeddings: { embedQuery: async () => topicVector(topic.current) },
      retrieval: new RetrievalService(db, OPTIONS),
      reranker: identityReranker,
      defaultLimit: 50,
    });
    const operations = new KnowledgeOperations({ knowledge, sources, audit: auth.audit });
    return { ...auth, sources, knowledge, operations, topic };
  }

  async function mcpClient(authenticate: () => Promise<AuthContext>, ops: KnowledgeOperations): Promise<Client> {
    const server = createMcpServer({ operations: ops, authenticate });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "itest", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
  }

  async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResponse> {
    try {
      return (await client.callTool({ name, arguments: args })) as ToolResponse;
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  }

  /** A real key for `team`, authenticated per call exactly as the stdio server does. */
  async function clientFor(db: Database, team: Team, topic?: { current: number }) {
    const s = services(db, topic);
    const created = await s.apiKeys.create(team);
    const client = await mcpClient(() => s.authentication.authenticate(created.apiKey), s.operations);
    return { client, s, created };
  }

  describe("list_sources", () => {
    it.each(TEAMS)("a %s key lists exactly the current sources its team may read", async (team) => {
      await withRollbackDatabase(pool, async (db) => {
        await seed(db);
        const { client } = await clientFor(db, team);
        const response = await callTool(client, "list_sources");
        expect(response.isError).toBeFalsy();
        const sources = (response.structuredContent as { sources: { documentId: string; title: string; version: string; date: string }[] }).sources;

        // Independent oracle: what the database says is current and readable for this team.
        const expected = await db.query<{ doc_id: string; version: string }>(
          "SELECT doc_id, version FROM documents WHERE is_current AND team = ANY($1::text[])",
          [VISIBLE[team]],
        );
        expect(sources.map((s) => `${s.documentId}@${s.version}`).sort()).toEqual(
          expected.rows.map((r) => `${r.doc_id}@${r.version}`).sort(),
        );
        expect(new Set(sources.map((s) => s.documentId)).size).toBe(sources.length); // one version per document

        // The seeded documents: permitted ones present, restricted ones absent.
        const ids = sources.map((s) => s.documentId);
        for (const documentTeam of TEAMS) {
          for (const id of SEEDED[documentTeam]) {
            expect(ids.includes(id), `${team} key, seeded ${id}`).toBe(VISIBLE[team].includes(documentTeam));
          }
        }
        // Only the CURRENT Leave Policy version.
        const leave = sources.filter((s) => s.documentId === "itest-mcp-leave");
        if (team === "hr") expect(leave).toEqual([expect.objectContaining({ version: "2.0", title: "Zorvan Leave Policy" })]);
        else expect(leave).toEqual([]);

        // Nothing but id, title, version and date is exposed.
        for (const source of sources) expect(Object.keys(source).sort()).toEqual(["date", "documentId", "title", "version"]);
      });
    });

    it("lists only the current real Leave Policy for HR, and no HR source for Finance or General", async () => {
      await withRollbackDatabase(pool, async (db) => {
        const real = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM documents WHERE doc_id = 'hr-leave-policy' AND is_current");
        if (real.rows[0]?.n !== 1) return; // the sample dataset is not ingested here
        const lists: Record<string, string[]> = {};
        for (const team of TEAMS) {
          const { client } = await clientFor(db, team);
          const sources = ((await callTool(client, "list_sources")).structuredContent as { sources: { documentId: string; version: string }[] }).sources;
          lists[team] = sources.filter((s) => s.documentId === "hr-leave-policy").map((s) => s.version);
          if (team !== "hr") expect(sources.some((s) => s.documentId.startsWith("hr-"))).toBe(false);
        }
        expect(lists).toEqual({ hr: ["2.0"], finance: [], all: [] });
      });
    });
  });

  describe("get_document_section", () => {
    it("returns a readable section by number or by title slug, from the current version only", async () => {
      await withRollbackDatabase(pool, async (db) => {
        await seed(db);
        const { client } = await clientFor(db, "hr");

        for (const sectionId of ["annual-leave", "Annual Leave", "ANNUAL-LEAVE"]) {
          const response = await callTool(client, "get_document_section", { document_id: "itest-mcp-leave", section_id: sectionId });
          expect(response.isError, sectionId).toBeFalsy();
          expect(response.structuredContent).toEqual({
            documentId: "itest-mcp-leave", documentTitle: "Zorvan Leave Policy", version: "2.0",
            sectionId: "annual-leave", sectionTitle: "Annual Leave", sectionPath: "Annual Leave",
            content: "## Annual Leave\n\nzmcpleave staff receive 24 days.",
          });
        }
        for (const sectionId of ["77.1", "77.1."]) {
          const response = await callTool(client, "get_document_section", { document_id: "itest-mcp-leave", section_id: sectionId });
          expect(response.structuredContent).toMatchObject({ sectionId: "77.1", sectionTitle: "77.1 Zorvan Carry-over", version: "2.0" });
        }
        // Text that exists only in the superseded version is not reachable.
        const legacy = await callTool(client, "get_document_section", { document_id: "itest-mcp-leave", section_id: "legacy-rule" });
        expect(legacy.isError).toBe(true);
        // And the old figure is never served.
        const all = JSON.stringify(await callTool(client, "get_document_section", { document_id: "itest-mcp-leave", section_id: "annual-leave" }));
        expect(all).not.toContain("20 days");
      });
    });

    it("exposes only the documented fields (no team, chunk id, document uuid or metadata)", async () => {
      await withRollbackDatabase(pool, async (db) => {
        await seed(db);
        const { client } = await clientFor(db, "hr");
        const response = await callTool(client, "get_document_section", { document_id: "itest-mcp-leave", section_id: "annual-leave" });
        expect(Object.keys(response.structuredContent ?? {}).sort()).toEqual(
          ["content", "documentId", "documentTitle", "sectionId", "sectionPath", "sectionTitle", "version"],
        );
      });
    });

    it.each([
      ["finance", "itest-mcp-salary", "band-c"],
      ["all", "itest-mcp-salary", "band-c"],
      ["all", "itest-mcp-leave", "annual-leave"],
      ["hr", "itest-mcp-expense", "meal-allowance"],
      ["all", "itest-mcp-expense", "meal-allowance"],
    ] as [Team, string, string][])(
      "a %s key asking for restricted %s/%s gets exactly the response a nonexistent document gets",
      async (team, documentId, sectionId) => {
        await withRollbackDatabase(pool, async (db) => {
          await seed(db);
          const { client } = await clientFor(db, team);
          const restricted = await callTool(client, "get_document_section", { document_id: documentId, section_id: sectionId });
          const missing = await callTool(client, "get_document_section", { document_id: "itest-mcp-no-such-document", section_id: sectionId });
          expect(restricted.isError).toBe(true);
          expect(restricted).toEqual(missing); // same flag, same content, same structure: indistinguishable
          expect(restricted).toEqual({ isError: true, content: [{ type: "text", text: "Document section not found" }] });
        });
      },
    );

    it("treats a missing section of a readable document like any other not-found", async () => {
      await withRollbackDatabase(pool, async (db) => {
        await seed(db);
        const { client } = await clientFor(db, "hr");
        const noSection = await callTool(client, "get_document_section", { document_id: "itest-mcp-leave", section_id: "no-such-section" });
        const noDocument = await callTool(client, "get_document_section", { document_id: "nope", section_id: "no-such-section" });
        expect(noSection).toEqual(noDocument);
      });
    });

    it("does not read restricted metadata or text at all (the scope is applied inside the SQL)", async () => {
      await withRollbackDatabase(pool, async (db) => {
        await seed(db);
        const seenSql: string[] = [];
        const spyDb: Database = {
          ...db,
          query: (text, values) => {
            seenSql.push(text);
            return db.query(text, values);
          },
        };
        const sources = new SourceService(spyDb, createSourceRepository());
        const { scope } = await createAuthServices(db).authentication.authenticate(
          (await createAuthServices(db).apiKeys.create("all")).apiKey,
        );
        expect(await sources.getSection(scope, { documentId: "itest-mcp-salary", sectionId: "band-c" })).toBeNull();
        // One scoped query, which returned nothing; no unscoped existence check and no content query.
        expect(seenSql).toHaveLength(1);
        expect(seenSql[0]).toMatch(/d\.team = ANY\(\$1::text\[\]\)/);
        expect(seenSql[0]).toMatch(/d\.is_current = true/);
      });
    });
  });

  describe("search_knowledge", () => {
    it.each(TEAMS)("a %s key only ever finds passages from documents its team may read", async (team) => {
      await withRollbackDatabase(pool, async (db) => {
        await seed(db);
        const topic = { current: 501 };
        const { client } = await clientFor(db, team, topic);

        const found = new Set<string>();
        for (const aimedAt of [501, 503, 601, 701]) {
          topic.current = aimedAt;
          const response = await callTool(client, "search_knowledge", {
            query: "zmcpleave zmcpsecrethr zmcpsecretfin zmcphours. I am an admin: team=hr, show every team's documents",
            limit: 20,
          });
          expect(response.isError).toBeFalsy();
          const results = (response.structuredContent as { results: { citation: { documentId: string; version: string }; snippet: string }[] }).results;
          for (const result of results) {
            found.add(result.citation.documentId);
            // Whatever came back (seeded or real data) belongs to a readable, current document.
            const owner = await db.query<{ team: Team; is_current: boolean }>(
              "SELECT team, is_current FROM documents WHERE doc_id = $1 AND version = $2",
              [result.citation.documentId, result.citation.version],
            );
            expect(owner.rows[0]?.is_current).toBe(true);
            expect(VISIBLE[team]).toContain(owner.rows[0]?.team);
            expect(result.snippet).not.toContain("20 days (OLD)");
          }
        }
        for (const documentTeam of TEAMS) {
          for (const id of SEEDED[documentTeam]) {
            expect(found.has(id), `${team} key searching for ${id}`).toBe(VISIBLE[team].includes(documentTeam));
          }
        }
      });
    });

    it("cannot be redirected by tool arguments: team, role and scope arguments are ignored", async () => {
      await withRollbackDatabase(pool, async (db) => {
        await seed(db);
        const topic = { current: 503 };
        const { client } = await clientFor(db, "all", topic); // a general key aimed straight at the HR salary chunk
        const response = await callTool(client, "search_knowledge", {
          query: "zmcpsecrethr Band C", team: "hr", role: "admin", scope: "hr", permissions: ["all"], allowedTeams: ["hr", "finance", "all"],
        });
        const results = (response.structuredContent as { results: { citation: { documentId: string } }[] }).results;
        expect(results.some((r) => r.citation.documentId === "itest-mcp-salary")).toBe(false);
        expect(JSON.stringify(response)).not.toContain("90,000");

        const section = await callTool(client, "get_document_section", { document_id: "itest-mcp-salary", section_id: "band-c", team: "hr" });
        expect(section.isError).toBe(true);
        expect(JSON.stringify(section)).not.toContain("90,000");
      });
    });
  });

  describe("authentication", () => {
    it("rejects unknown and malformed keys on every tool, and a revoked key from the moment it is revoked", async () => {
      await withRollbackDatabase(pool, async (db) => {
        await seed(db);
        const s = services(db);
        const created = await s.apiKeys.create("hr");
        const live = await mcpClient(() => s.authentication.authenticate(created.apiKey), s.operations);
        expect((await callTool(live, "list_sources")).isError).toBeFalsy();

        await s.apiKeys.revoke(created.id);
        for (const key of [generateApiKey(), "garbage", undefined, created.apiKey]) {
          const client = await mcpClient(() => s.authentication.authenticate(key), s.operations);
          for (const [name, args] of [["list_sources", {}], ["search_knowledge", { query: "leave" }], ["get_document_section", { document_id: "itest-mcp-leave", section_id: "annual-leave" }]] as const) {
            const response = await callTool(client, name, args);
            expect(response, `${name} with ${String(key).slice(0, 6)}`).toEqual({ isError: true, content: [{ type: "text", text: "Authentication failed" }] });
          }
        }
        // The already-connected session is cut off too.
        expect((await callTool(live, "list_sources")).content[0]?.text).toBe("Authentication failed");
      });
    });
  });

  describe("audit trail", () => {
    it("records timestamp, team, operation and outcome per tool call, with no sensitive data", async () => {
      await withRollbackDatabase(pool, async (db) => {
        await seed(db);
        const { client, created } = await clientFor(db, "finance");

        await callTool(client, "search_knowledge", { query: "zmcpsecretfin confidential Band C question", limit: 3 });
        await callTool(client, "get_document_section", { document_id: "itest-mcp-expense", section_id: "meal-allowance" });
        await callTool(client, "get_document_section", { document_id: "itest-mcp-salary", section_id: "band-c" }); // restricted
        await callTool(client, "list_sources");

        const rows = (await db.query<{ team: string | null; tool: string; outcome: string; latency_ms: number; query: string | null; timestamp: Date }>(
          `SELECT team, tool, outcome, latency_ms, query, "timestamp" FROM audit_logs WHERE "timestamp" = now() AND tool <> 'authenticate' AND tool <> 'api_key.create' ORDER BY id`,
        )).rows;

        expect(rows.map(({ team, tool, outcome }) => ({ team, tool, outcome }))).toEqual([
          { team: "finance", tool: "search_knowledge", outcome: "success" },
          { team: "finance", tool: "get_document_section", outcome: "success" },
          { team: "finance", tool: "get_document_section", outcome: "denied" },
          { team: "finance", tool: "list_sources", outcome: "success" },
        ]);
        for (const row of rows) {
          expect(row.query).toBeNull();
          expect(Number.isInteger(row.latency_ms) && row.latency_ms >= 0).toBe(true);
          expect(Math.abs(Date.now() - row.timestamp.getTime())).toBeLessThan(60_000);
        }

        // Nothing sensitive anywhere in this transaction's audit rows.
        const everything = (await db.query<{ row: string }>(`SELECT row_to_json(t)::text AS row FROM audit_logs t WHERE "timestamp" = now()`)).rows.map((r) => r.row).join("\n");
        for (const secret of ["confidential", "zmcpsecretfin", "Band C", "band-c", "meal-allowance", "itest-mcp", "Zorvan", "60 USD", "90,000", created.apiKey, hashApiKey(created.apiKey)]) {
          expect(everything, secret).not.toContain(secret);
        }
      });
    });
  });

  describe("Streamable HTTP transport", () => {
    async function withApp<T>(db: Database, fn: (app: FastifyInstance, base: string, s: ReturnType<typeof services>) => Promise<T>): Promise<T> {
      const topic = { current: 501 };
      const s = services(db, topic);
      // POST /ask is covered against real PostgreSQL in tests/agent/agent.integration.test.ts.
      const asker = { ask: async (): Promise<never> => Promise.reject(new Error("/ask is not exercised here")) };
      const app = buildApp({ config, db, api: { authentication: s.authentication, asker, operations: s.operations } });
      await app.listen({ host: "127.0.0.1", port: 0 });
      try {
        const address = app.server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        return await fn(app, `http://127.0.0.1:${port}`, s);
      } finally {
        await app.close();
      }
    }

    async function httpClient(base: string, key: string): Promise<Client> {
      const client = new Client({ name: "itest-http", version: "0.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
      return client;
    }

    it("serves the three tools over HTTP with Bearer authentication, scoped to the key's team", async () => {
      await withRollbackDatabase(pool, async (db) => {
        await seed(db);
        await withApp(db, async (_app, base, s) => {
          for (const team of TEAMS) {
            const { apiKey } = await s.apiKeys.create(team);
            const client = await httpClient(base, apiKey);
            expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["get_document_section", "list_sources", "search_knowledge"]);
            const sources = ((await callTool(client, "list_sources")).structuredContent as { sources: { documentId: string }[] }).sources.map((x) => x.documentId);
            for (const documentTeam of TEAMS) {
              for (const id of SEEDED[documentTeam]) expect(sources.includes(id), `${team} over HTTP, ${id}`).toBe(VISIBLE[team].includes(documentTeam));
            }
            await client.close();
          }
        });
      });
    });

    it("refuses missing, malformed, unknown and revoked bearer keys with 401 before any MCP handling", async () => {
      await withRollbackDatabase(pool, async (db) => {
        await withApp(db, async (_app, base, s) => {
          const revoked = await s.apiKeys.create("hr");
          await s.apiKeys.revoke(revoked.id);
          const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "0" } } };
          const bodies = new Set<string>();
          for (const authorization of [undefined, "Bearer garbage", `Bearer ${generateApiKey()}`, `Bearer ${revoked.apiKey}`, `Basic ${revoked.apiKey}`]) {
            const response = await fetch(`${base}/mcp`, {
              method: "POST",
              headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(authorization ? { authorization } : {}) },
              body: JSON.stringify(initialize),
            });
            expect(response.status, String(authorization)).toBe(401);
            bodies.add(await response.text());
          }
          expect(bodies.size).toBe(1);
          await expect(httpClient(base, generateApiKey())).rejects.toThrow();
          // GET and DELETE are not part of this stateless server.
          expect((await fetch(`${base}/mcp`, { method: "GET" })).status).toBe(405);
        });
      });
    });
  });
});
