import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AuthContext } from "../auth/api-key.types.js";
import { AuthenticationError } from "../auth/authentication.service.js";
import { KnowledgeServiceError } from "../knowledge/knowledge.service.js";
import { searchInputShape, type KnowledgeOperations } from "../knowledge/knowledge-operations.js";
import { sectionRequestSchema } from "../knowledge/source.service.js";
import { silentLogger, type Logger } from "../shared/logger.js";

export const MCP_TOOL_NAMES = ["search_knowledge", "get_document_section", "list_sources"] as const;

export interface McpServerDeps {
  operations: KnowledgeOperations;
  /**
   * Identifies the caller for ONE tool call. It must authenticate against the API key service
   * every time (never cache an AccessScope across calls) and throw on failure. The identity can
   * only come from here: tool arguments are never consulted for a team, role or permission.
   */
  authenticate: () => Promise<AuthContext>;
  logger?: Logger;
}

const text = (message: string): CallToolResult["content"] => [{ type: "text", text: message }];

function ok(value: object): CallToolResult {
  return { content: text(JSON.stringify(value, null, 2)), structuredContent: { ...value } };
}

function failure(message: string): CallToolResult {
  return { isError: true, content: text(message) };
}

/**
 * Builds the MCP server exposing exactly three read-only tools. The server is transport-agnostic:
 * stdio and Streamable HTTP differ only in how `authenticate` obtains the caller's API key.
 * Errors are generic; internal details never reach the client.
 */
export function createMcpServer(deps: McpServerDeps): McpServer {
  const logger = deps.logger ?? silentLogger;
  const server = new McpServer({ name: "secure-knowledge-assistant", version: "0.1.0" });

  /** Authenticates, runs the tool with the caller's context, and maps every failure to a safe message. */
  async function guarded(run: (context: AuthContext) => Promise<CallToolResult>): Promise<CallToolResult> {
    let context: AuthContext;
    try {
      context = await deps.authenticate();
    } catch (error) {
      return failure(
        error instanceof AuthenticationError ? "Authentication failed" : "Authentication is temporarily unavailable",
      );
    }
    try {
      return await run(context);
    } catch (error) {
      logger.error({ errorName: error instanceof Error ? error.name : "unknown" }, "tool call failed");
      return failure(
        error instanceof KnowledgeServiceError
          ? "The knowledge service is temporarily unavailable"
          : "Internal error",
      );
    }
  }

  const readOnly = { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false };

  server.registerTool(
    "search_knowledge",
    {
      title: "Search knowledge",
      description:
        "Search the company knowledge base you are authorised to read. Returns the most relevant passages " +
        "with citations (document id, version, section id). Retrieval only: it does not generate an answer.",
      inputSchema: searchInputShape,
      annotations: readOnly,
    },
    (args) => guarded(async ({ scope }) => ok(await deps.operations.search(scope, args))),
  );

  server.registerTool(
    "get_document_section",
    {
      title: "Get document section",
      description:
        "Read the full text of one section of a document, using the document_id and section_id from a search " +
        "result or from list_sources. Returns a generic not-found error if it is unavailable to you.",
      inputSchema: {
        document_id: sectionRequestSchema.shape.documentId,
        section_id: sectionRequestSchema.shape.sectionId,
      },
      annotations: readOnly,
    },
    ({ document_id, section_id }) =>
      guarded(async ({ scope }) => {
        const section = await deps.operations.getSection(scope, { documentId: document_id, sectionId: section_id });
        // The same response whether the document is missing or restricted.
        return section === null ? failure("Document section not found") : ok(section);
      }),
  );

  server.registerTool(
    "list_sources",
    {
      title: "List sources",
      description: "List the current documents you are authorised to read (id, title, version, date).",
      inputSchema: z.object({}).shape,
      annotations: readOnly,
    },
    () => guarded(async ({ scope }) => ok(await deps.operations.listSources(scope))),
  );

  return server;
}
