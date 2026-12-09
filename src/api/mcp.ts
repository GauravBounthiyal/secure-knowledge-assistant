import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import type { KnowledgeOperations } from "../knowledge/knowledge-operations.js";
import { createMcpServer } from "../mcp/server.js";
import type { Logger } from "../shared/logger.js";
import { getAuthContext, type AuthenticationHook } from "./authentication.js";

/**
 * MCP over Streamable HTTP at POST /mcp.
 *
 * AUTHENTICATION: `Authorization: Bearer <API key>`, verified by the same authentication hook as
 * /ask BEFORE the MCP transport sees the request. (The SDK's own HTTP auth helpers are built for
 * OAuth access tokens; API keys are checked by our service instead.) Stateless: every HTTP
 * request gets its own server bound to that request's authenticated context, so nothing about
 * an identity survives between requests.
 */
export function registerMcpRoute(
  app: FastifyInstance,
  deps: { authenticate: AuthenticationHook; operations: KnowledgeOperations; logger?: Logger },
): void {
  app.post("/mcp", { onRequest: deps.authenticate }, async (request, reply) => {
    const context = getAuthContext(request);
    const server = createMcpServer({
      operations: deps.operations,
      authenticate: async () => context,
      ...(deps.logger ? { logger: deps.logger } : {}),
    });
    // No sessionIdGenerator = stateless mode; JSON responses, no SSE streams.
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });

    reply.hijack();
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error) {
      deps.logger?.error({ errorName: error instanceof Error ? error.name : "unknown" }, "mcp request failed");
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { "content-type": "application/json" });
        reply.raw.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null }));
      }
    }
  });

  // Stateless server: no standalone SSE stream and no sessions to terminate.
  const methodNotAllowed = async (_request: unknown, reply: { code(n: number): { header(k: string, v: string): { send(b: unknown): unknown } } }) =>
    reply.code(405).header("Allow", "POST").send({ error: "method_not_allowed", message: "Use POST" });
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);
}
