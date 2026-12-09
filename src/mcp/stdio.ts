import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createAuthServices } from "../auth/create-auth-services.js";
import { loadConfig } from "../config/index.js";
import { createDatabase } from "../database/pool.js";
import { createKnowledgeOperations } from "../knowledge/create-knowledge-operations.js";
import type { Logger } from "../shared/logger.js";
import { createMcpServer } from "./server.js";

/**
 * MCP server over stdio, started by an MCP client as a child process.
 *
 * AUTHENTICATION: the stdio transport carries no credentials (the MCP specification says stdio
 * servers take them from the environment). The caller's API key is therefore supplied to this
 * process when the client launches it, in SKA_API_KEY, and is verified by the same
 * AuthenticationService as REST: at startup, and again on EVERY tool call, so revoking the key
 * takes effect immediately. The key is never accepted from a tool argument and never logged.
 *
 * stdout carries the protocol, so everything this process logs goes to stderr.
 */
const stderrLogger: Logger = {
  info: (fields, message) => console.error(`[info] ${message} ${JSON.stringify(fields)}`),
  warn: (fields, message) => console.error(`[warn] ${message} ${JSON.stringify(fields)}`),
  error: (fields, message) => console.error(`[error] ${message} ${JSON.stringify(fields)}`),
};

async function main(): Promise<number> {
  const apiKey = process.env["SKA_API_KEY"];
  if (!apiKey) {
    console.error("SKA_API_KEY is required: the API key this MCP server authenticates as (see README).");
    return 2;
  }

  const config = loadConfig();
  const db = createDatabase(config.databaseUrl);
  const { authentication, audit } = createAuthServices(db, stderrLogger);
  const { knowledge, operations } = createKnowledgeOperations(config, db, audit, stderrLogger);

  // Fail closed at startup rather than serving tools that can never succeed.
  try {
    await authentication.authenticate(apiKey);
  } catch {
    console.error("Authentication failed: SKA_API_KEY is not a valid, active API key.");
    await db.close();
    return 1;
  }

  const server = createMcpServer({
    operations,
    authenticate: () => authentication.authenticate(apiKey),
    logger: stderrLogger,
  });

  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await server.close().catch(() => undefined);
    await knowledge.close().catch(() => undefined);
    await db.close().catch(() => undefined);
  };
  process.once("SIGTERM", () => void stop().then(() => process.exit(0)));
  process.once("SIGINT", () => void stop().then(() => process.exit(0)));
  process.stdin.once("close", () => void stop().then(() => process.exit(0))); // client went away

  await server.connect(new StdioServerTransport());
  console.error("MCP server ready (stdio)");
  return -1; // keep running
}

main().then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
