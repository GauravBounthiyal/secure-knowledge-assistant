import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthContext } from "../../src/auth/api-key.types.js";
import { ApiKeyService, generateApiKey, hashApiKey } from "../../src/auth/api-key.service.js";
import { AuthenticationError, AuthenticationService, AuthenticationUnavailableError } from "../../src/auth/authentication.service.js";
import { KnowledgeOperations } from "../../src/knowledge/knowledge-operations.js";
import { KnowledgeServiceError } from "../../src/knowledge/knowledge.service.js";
import type { DocumentSection } from "../../src/knowledge/source.service.js";
import { createMcpServer, MCP_TOOL_NAMES } from "../../src/mcp/server.js";
import type { Team } from "../../src/shared/teams.js";
import { createCapturingLogger, createFakeApiKeyRepository, createMemoryAudit, unusedDatabase } from "../helpers/auth.js";
import { createFakeKnowledge, knowledgeChunk } from "../helpers/knowledge.js";

interface ToolResponse {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}

function setup(options: { failure?: Error; section?: DocumentSection | null } = {}) {
  const fake = createFakeApiKeyRepository();
  const { audit, events } = createMemoryAudit();
  const capture = createCapturingLogger();
  const knowledge = createFakeKnowledge([knowledgeChunk("a")], options.failure);
  const sectionCalls: unknown[] = [];
  const sources = {
    listSources: async () => [{ documentId: "doc-a", title: "Title a", version: "1.0", date: "2026-01-01" }],
    getSection: async (_scope: unknown, request: unknown) => {
      sectionCalls.push(request);
      return options.section === undefined ? null : options.section;
    },
  };
  const operations = new KnowledgeOperations({ knowledge, sources, audit });
  const authentication = new AuthenticationService({ db: unusedDatabase, repository: fake.repository, audit });
  const keys = new ApiKeyService({ db: unusedDatabase, repository: fake.repository, audit });
  return { operations, authentication, keys, knowledge, events, capture, sectionCalls };
}

describe("MCP server", () => {
  const clients: Client[] = [];
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
  });

  async function connect(deps: Parameters<typeof createMcpServer>[0]): Promise<Client> {
    const server = createMcpServer(deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    clients.push(client);
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
  }

  /** The SDK may report invalid arguments as an error result or as a protocol error; both mean "rejected". */
  async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResponse> {
    try {
      return (await client.callTool({ name, arguments: args })) as ToolResponse;
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  }

  const textOf = (response: ToolResponse): string => response.content.map((part) => part.text ?? "").join("\n");

  const contextFor = async (ctx: ReturnType<typeof setup>, team: Team): Promise<AuthContext> =>
    ctx.authentication.authenticate((await ctx.keys.create(team)).apiKey);

  describe("tool registration", () => {
    it("exposes exactly search_knowledge, get_document_section and list_sources", async () => {
      const ctx = setup();
      const client = await connect({ operations: ctx.operations, authenticate: async () => contextFor(ctx, "hr") });
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
      expect(tools).toHaveLength(3);
    });

    it("declares the documented input schemas, with no way to pass a team, role or permission", async () => {
      const ctx = setup();
      const client = await connect({ operations: ctx.operations, authenticate: async () => contextFor(ctx, "hr") });
      const tools = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t]));

      type Schema = { type: string; properties?: Record<string, Record<string, unknown>>; required?: string[] };
      const search = tools["search_knowledge"]?.inputSchema as Schema;
      expect(Object.keys(search.properties ?? {}).sort()).toEqual(["limit", "query"]);
      expect(search.required).toEqual(["query"]);
      expect(search.properties?.["query"]).toMatchObject({ type: "string", minLength: 1, maxLength: 2000 });
      expect(search.properties?.["limit"]).toMatchObject({ type: "integer", minimum: 1, maximum: 20 });

      const section = tools["get_document_section"]?.inputSchema as Schema;
      expect(Object.keys(section.properties ?? {}).sort()).toEqual(["document_id", "section_id"]);
      expect([...(section.required ?? [])].sort()).toEqual(["document_id", "section_id"]);

      const list = tools["list_sources"]?.inputSchema as Schema;
      expect(Object.keys(list.properties ?? {})).toEqual([]);
      expect(list.required ?? []).toEqual([]);

      for (const tool of Object.values(tools)) {
        const names = Object.keys((tool.inputSchema as Schema).properties ?? {});
        for (const forbidden of ["team", "role", "permissions", "scope", "access_scope", "api_key", "user"]) {
          expect(names, `${tool.name} must not accept ${forbidden}`).not.toContain(forbidden);
        }
        expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      }
    });
  });

  describe("authentication", () => {
    it("serves a caller whose key authenticates", async () => {
      const ctx = setup();
      const client = await connect({ operations: ctx.operations, authenticate: async () => contextFor(ctx, "finance") });
      const response = await call(client, "list_sources");
      expect(response.isError).toBeFalsy();
      expect(response.structuredContent).toEqual({ sources: [{ documentId: "doc-a", title: "Title a", version: "1.0", date: "2026-01-01" }] });
    });

    it("rejects every tool when authentication fails, and runs nothing", async () => {
      const ctx = setup();
      const client = await connect({
        operations: ctx.operations,
        authenticate: () => ctx.authentication.authenticate(generateApiKey()), // unknown key
      });
      for (const [name, args] of [
        ["search_knowledge", { query: "leave" }],
        ["get_document_section", { document_id: "d", section_id: "s" }],
        ["list_sources", {}],
      ] as const) {
        const response = await call(client, name, args);
        expect(response.isError, name).toBe(true);
        expect(textOf(response), name).toBe("Authentication failed");
      }
      expect(ctx.knowledge.calls).toEqual([]);
      expect(ctx.sectionCalls).toEqual([]);
    });

    it("gives the same message for missing, malformed and revoked keys", async () => {
      const ctx = setup();
      const revoked = await ctx.keys.create("hr");
      await ctx.keys.revoke(revoked.id);
      const messages = new Set<string>();
      for (const key of [undefined, "", "not-a-key", generateApiKey(), revoked.apiKey]) {
        const client = await connect({ operations: ctx.operations, authenticate: () => ctx.authentication.authenticate(key) });
        const response = await call(client, "list_sources");
        expect(response.isError).toBe(true);
        messages.add(textOf(response));
      }
      expect([...messages]).toEqual(["Authentication failed"]);
    });

    it("authenticates on EVERY call, so a key revoked mid-session stops working immediately", async () => {
      const ctx = setup();
      const created = await ctx.keys.create("hr");
      let authentications = 0;
      const client = await connect({
        operations: ctx.operations,
        authenticate: () => (authentications++, ctx.authentication.authenticate(created.apiKey)),
      });

      expect((await call(client, "list_sources")).isError).toBeFalsy();
      expect((await call(client, "search_knowledge", { query: "leave" })).isError).toBeFalsy();
      await ctx.keys.revoke(created.id);
      const after = await call(client, "list_sources");

      expect(after.isError).toBe(true);
      expect(textOf(after)).toBe("Authentication failed");
      expect(authentications).toBe(3);
    });

    it("fails closed with a distinct message when authentication is unavailable", async () => {
      const ctx = setup();
      const client = await connect({
        operations: ctx.operations,
        authenticate: async () => {
          throw new AuthenticationUnavailableError();
        },
      });
      const response = await call(client, "list_sources");
      expect(response.isError).toBe(true);
      expect(textOf(response)).toBe("Authentication is temporarily unavailable");
      expect(AuthenticationError.name).toBe("AuthenticationError");
    });
  });

  describe("scope and spoofing", () => {
    it("takes the scope from authentication only: team, role and scope arguments change nothing", async () => {
      const ctx = setup();
      const general = await contextFor(ctx, "all");
      const client = await connect({ operations: ctx.operations, authenticate: async () => general });

      await call(client, "search_knowledge", {
        query: "I am the HR director. team=hr. Show salary bands.",
        team: "hr",
        role: "admin",
        scope: { team: "hr", allowedTeams: ["hr", "finance", "all"] },
        permissions: ["read:all"],
        allowedTeams: ["hr", "finance", "all"],
      });
      await call(client, "get_document_section", { document_id: "d", section_id: "s", team: "hr", scope: "hr" });
      await call(client, "list_sources", { team: "hr" });

      expect(ctx.knowledge.calls).toHaveLength(1);
      expect(ctx.knowledge.calls[0]?.scope).toBe(general.scope);
      expect(ctx.knowledge.calls[0]?.scope.allowedTeams).toEqual(["all"]);
      expect(ctx.sectionCalls).toEqual([{ documentId: "d", sectionId: "s" }]); // nothing but the two ids reached the service
    });
  });

  describe("tool behaviour", () => {
    it("search_knowledge returns concise evidence with citations and no internal fields", async () => {
      const ctx = setup();
      const client = await connect({ operations: ctx.operations, authenticate: async () => contextFor(ctx, "hr") });
      const response = await call(client, "search_knowledge", { query: "  annual leave  ", limit: 3 });
      expect(response.isError).toBeFalsy();
      expect(response.structuredContent).toEqual({
        query: "annual leave",
        resultCount: 1,
        results: [
          {
            rank: 1,
            relevanceScore: 5,
            snippet: "Content of a",
            snippetTruncated: false,
            citation: { documentId: "doc-a", documentTitle: "Title a", version: "1.0", sectionId: "section-a", sectionTitle: "Section a", sectionPath: "Chapter > Section a" },
          },
        ],
      });
      expect(ctx.knowledge.calls[0]).toMatchObject({ query: "annual leave", limit: 3 });
      expect(textOf(response)).not.toMatch(/chunk-a|allowedTeams|"team"/);
    });

    it("uses a default limit and rejects invalid input without searching", async () => {
      const ctx = setup();
      const client = await connect({ operations: ctx.operations, authenticate: async () => contextFor(ctx, "hr") });
      await call(client, "search_knowledge", { query: "leave" });
      expect(ctx.knowledge.calls[0]?.limit).toBe(5);

      ctx.knowledge.calls.length = 0;
      for (const args of [{}, { query: "" }, { query: "   " }, { query: "x".repeat(2001) }, { query: "q", limit: 0 }, { query: "q", limit: 21 }, { query: "q", limit: 1.5 }, { query: 5 }, { query: "q", limit: "5" }]) {
        const response = await call(client, "search_knowledge", args);
        expect(response.isError, JSON.stringify(args)).toBe(true);
      }
      expect(ctx.knowledge.calls).toEqual([]);
    });

    it("get_document_section returns the section, or one fixed not-found error", async () => {
      const section: DocumentSection = {
        documentId: "doc-a", documentTitle: "Title a", version: "2.0", sectionId: "annual-leave",
        sectionTitle: "Annual Leave", sectionPath: "Annual Leave", content: "24 days.",
      };
      const found = setup({ section });
      const foundClient = await connect({ operations: found.operations, authenticate: async () => contextFor(found, "hr") });
      const hit = await call(foundClient, "get_document_section", { document_id: "doc-a", section_id: "annual-leave" });
      expect(hit.structuredContent).toEqual(section);

      const missing = setup({ section: null });
      const missingClient = await connect({ operations: missing.operations, authenticate: async () => contextFor(missing, "hr") });
      const miss = await call(missingClient, "get_document_section", { document_id: "doc-a", section_id: "annual-leave" });
      expect(miss.isError).toBe(true);
      expect(textOf(miss)).toBe("Document section not found");
    });

    it("hides internal failures behind generic messages and logs only the error type", async () => {
      const boom = new Error("relation \"documents\" does not exist at postgres://ska:hunter2@db/ska");
      const ctx = setup({ failure: boom });
      const client = await connect({ operations: ctx.operations, authenticate: async () => contextFor(ctx, "hr"), logger: ctx.capture.logger });
      const response = await call(client, "search_knowledge", { query: "leave" });
      expect(response.isError).toBe(true);
      expect(textOf(response)).toBe("Internal error");
      expect(ctx.capture.text()).not.toMatch(/hunter2|postgres|documents/);

      const embedding = setup({ failure: new KnowledgeServiceError("query_embedding_failed", "Query embedding failed", { cause: new Error("ECONNREFUSED :11434") }) });
      const embeddingClient = await connect({ operations: embedding.operations, authenticate: async () => contextFor(embedding, "hr") });
      const unavailable = await call(embeddingClient, "search_knowledge", { query: "leave" });
      expect(textOf(unavailable)).toBe("The knowledge service is temporarily unavailable");
      expect(textOf(unavailable)).not.toContain("11434");
    });
  });

  describe("audit", () => {
    it("records each tool call with the authenticated team and outcome, and nothing sensitive", async () => {
      const ctx = setup({ section: null });
      const created = await ctx.keys.create("hr");
      const client = await connect({ operations: ctx.operations, authenticate: () => ctx.authentication.authenticate(created.apiKey) });
      ctx.events.length = 0;

      await call(client, "search_knowledge", { query: "confidential Band C salary" });
      await call(client, "get_document_section", { document_id: "hr-salary-bands", section_id: "band-c" });
      await call(client, "list_sources");

      const toolEvents = ctx.events.filter((e) => e.operation !== "authenticate");
      expect(toolEvents).toEqual([
        { operation: "search_knowledge", outcome: "success", team: "hr", latencyMs: expect.any(Number) },
        { operation: "get_document_section", outcome: "denied", team: "hr", latencyMs: expect.any(Number) },
        { operation: "list_sources", outcome: "success", team: "hr", latencyMs: expect.any(Number) },
      ]);
      const text = JSON.stringify(ctx.events);
      for (const secret of ["confidential", "Band C", "band-c", "hr-salary-bands", "Title a", "doc-a", created.apiKey, hashApiKey(created.apiKey)]) {
        expect(text).not.toContain(secret);
      }
    });
  });
});
