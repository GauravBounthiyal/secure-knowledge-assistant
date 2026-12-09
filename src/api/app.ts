import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { AppConfig } from "../config/index.js";
import type { Database } from "../database/pool.js";
import type { Authenticator } from "../auth/authentication.service.js";
import type { KnowledgeOperations } from "../knowledge/knowledge-operations.js";
import type { Logger } from "../shared/logger.js";
import { registerAskRoute, type Asker } from "./ask.js";
import { registerAuthentication } from "./authentication.js";
import { registerErrorHandling } from "./errors.js";
import { registerHealthRoute } from "./health.js";
import { registerMcpRoute } from "./mcp.js";

/** Credentials never reach the logs, even if a future route logs the request. */
export const LOG_REDACT_PATHS = ["req.headers.authorization", "req.headers.x-api-key"];

/**
 * Request log fields. Fastify's default serializer logs the full URL, which includes the query
 * string; a client that wrongly puts its API key there (credentials are accepted ONLY in the
 * Authorization header) would then have it written to the logs. Only the path is logged.
 */
export const LOG_SERIALIZERS = {
  req(request: FastifyRequest) {
    return {
      method: request.method,
      url: request.url.slice(0, request.url.includes("?") ? request.url.indexOf("?") : undefined),
      host: request.host,
      remoteAddress: request.ip,
      remotePort: request.socket.remotePort ?? 0,
    };
  },
};

/** Services behind the authenticated routes (/ask, /mcp). Omitted in tests that only need /health. */
export interface ApiServices {
  authentication: Authenticator;
  asker: Asker;
  operations: KnowledgeOperations;
  logger?: Logger;
}

export interface AppDependencies {
  config: AppConfig;
  db: Database;
  api?: ApiServices;
}

/** Builds the Fastify instance without listening, so tests can use app.inject(). */
export function buildApp({ config, db, api }: AppDependencies): FastifyInstance {
  const app = Fastify({
    logger:
      config.nodeEnv === "test"
        ? false
        : {
            level: "info",
            redact: LOG_REDACT_PATHS,
            serializers: LOG_SERIALIZERS,
          },
    // Reject oversized bodies early; questions are short text.
    bodyLimit: 64 * 1024,
  });

  registerErrorHandling(app);
  registerHealthRoute(app, { db });

  if (api) {
    // One authentication hook for every protected route, REST and MCP alike.
    const authenticate = registerAuthentication(app, { authentication: api.authentication });
    registerAskRoute(app, { authenticate, asker: api.asker });
    registerMcpRoute(app, {
      authenticate,
      operations: api.operations,
      ...(api.logger ? { logger: api.logger } : {}),
    });
  }

  return app;
}
