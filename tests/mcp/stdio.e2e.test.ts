import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuthServices } from "../../src/auth/create-auth-services.js";
import { generateApiKey } from "../../src/auth/api-key.service.js";
import { createDatabase, type Database } from "../../src/database/pool.js";
import type { Team } from "../../src/shared/teams.js";

/**
 * Spawns the real stdio MCP server as a child process and talks to it through the official
 * client, authenticating with an API key passed in the environment, exactly as a real MCP
 * client would. Opt-in because it commits two short-lived key rows to the database (removed
 * again by explicit id) and needs the sample documents to be ingested:
 *
 *   MCP_E2E=1 TEST_DATABASE_URL=postgres://... npx vitest run tests/mcp/stdio.e2e.test.ts
 */
const databaseUrl = process.env["TEST_DATABASE_URL"];
const enabled = Boolean(databaseUrl) && process.env["MCP_E2E"] === "1";

interface ToolResponse {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}

describe.skipIf(!enabled)("stdio MCP server (end to end, child process)", () => {
  let db: Database;
  const createdKeyIds: string[] = [];
  const keys = {} as Record<Team, { id: string; apiKey: string }>;

  beforeAll(async () => {
    db = createDatabase(databaseUrl as string);
    const { apiKeys } = createAuthServices(db);
    for (const team of ["hr", "all"] as const) {
      const created = await apiKeys.create(team);
      keys[team] = { id: created.id, apiKey: created.apiKey };
      createdKeyIds.push(created.id);
    }
  });

  afterAll(async () => {
    // Remove only this test's own keys, by explicit id.
    for (const id of createdKeyIds) await db.query("DELETE FROM api_keys WHERE id = $1", [id]);
    await db.close();
  });

  async function connect(apiKey: string): Promise<Client> {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/mcp/stdio.ts"],
      env: { PATH: process.env["PATH"] ?? "", DATABASE_URL: databaseUrl as string, SKA_API_KEY: apiKey, LOG_LEVEL: "error" },
      stderr: "ignore",
    });
    const client = new Client({ name: "stdio-e2e", version: "0.0.0" });
    await client.connect(transport);
    return client;
  }

  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as ToolResponse;

  it("lists exactly three tools and serves an HR key its own documents", async () => {
    const client = await connect(keys.hr.apiKey);
    try {
      expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["get_document_section", "list_sources", "search_knowledge"]);

      const sources = ((await call(client, "list_sources")).structuredContent as { sources: { documentId: string; version: string }[] }).sources;
      expect(sources.filter((s) => s.documentId === "hr-leave-policy")).toEqual([expect.objectContaining({ version: "2.0" })]);

      const section = await call(client, "get_document_section", { document_id: "hr-leave-policy", section_id: "annual-leave" });
      expect(section.isError).toBeFalsy();
      expect(JSON.stringify(section.structuredContent)).toContain("24 days");
      expect(JSON.stringify(section.structuredContent)).not.toContain("20 days");
    } finally {
      await client.close();
    }
  }, 60_000);

  it("gives a general key no HR sources and a not-found indistinguishable from a nonexistent document", async () => {
    const client = await connect(keys.all.apiKey);
    try {
      const sources = ((await call(client, "list_sources")).structuredContent as { sources: { documentId: string }[] }).sources;
      expect(sources.some((s) => s.documentId.startsWith("hr-"))).toBe(false);

      const restricted = await call(client, "get_document_section", { document_id: "hr-leave-policy", section_id: "annual-leave", team: "hr" });
      const missing = await call(client, "get_document_section", { document_id: "no-such-document", section_id: "annual-leave" });
      expect(restricted.isError).toBe(true);
      expect(restricted).toEqual(missing);
    } finally {
      await client.close();
    }
  }, 60_000);

  it("fails every call as soon as the key is revoked, without restarting the server", async () => {
    const { apiKeys } = createAuthServices(db);
    const created = await apiKeys.create("hr");
    createdKeyIds.push(created.id);
    const client = await connect(created.apiKey);
    try {
      expect((await call(client, "list_sources")).isError).toBeFalsy();
      await apiKeys.revoke(created.id);
      expect(await call(client, "list_sources")).toEqual({ isError: true, content: [{ type: "text", text: "Authentication failed" }] });
    } finally {
      await client.close();
    }
  }, 60_000);

  it("refuses to start with an invalid key or without one, and says nothing about why on stdout", async () => {
    for (const apiKey of [generateApiKey(), ""]) {
      const child = spawn(process.execPath, ["--import", "tsx", "src/mcp/stdio.ts"], {
        env: { PATH: process.env["PATH"] ?? "", DATABASE_URL: databaseUrl as string, SKA_API_KEY: apiKey },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
      expect(code).not.toBe(0);
      expect(stdout).toBe(""); // stdout is reserved for the protocol
      expect(stderr).not.toContain(apiKey || "ska_");
    }
  }, 60_000);
});
