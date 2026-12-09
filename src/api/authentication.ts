import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AuthenticationError, type Authenticator } from "../auth/authentication.service.js";
import type { AuthContext } from "../auth/api-key.types.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the authentication preHandler; null on routes that do not use it. */
    auth: AuthContext | null;
  }
}

/**
 * Extracts the token from `Authorization: Bearer <token>`. The only credential location is
 * that header: never the URL, query string or body. Returns undefined for anything else.
 */
export function extractBearerToken(header: unknown): string | undefined {
  if (typeof header !== "string") return undefined;
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  return match?.[1];
}

/** The authenticated context for a request that went through the authentication preHandler. */
export function getAuthContext(request: FastifyRequest): AuthContext {
  if (request.auth === null || request.auth === undefined) {
    // A protected handler was reached without authentication: a wiring bug, so fail closed.
    throw new Error("route requires the authentication preHandler");
  }
  return request.auth;
}

/** A Fastify hook that authenticates the request. Usable as `onRequest` or `preHandler`. */
export type AuthenticationHook = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

/**
 * Registers request authentication and returns the hook to put on protected routes:
 *
 *   const authenticate = registerAuthentication(app, { authentication });
 *   app.post("/ask", { onRequest: authenticate }, handler);
 *
 * Prefer `onRequest`: authentication then happens before the body is read or parsed, so an
 * unauthenticated caller always gets 401, never a body-parsing error.
 *
 * Success: `request.auth` carries the team and AccessScope for downstream handlers.
 * Failure: HTTP 401 with one fixed body for a missing, malformed, unknown or revoked key.
 * Dependency failure: HTTP 503 (access is still denied). Credentials are never logged.
 */
export function registerAuthentication(
  app: FastifyInstance,
  deps: { authentication: Authenticator },
): AuthenticationHook {
  app.decorateRequest("auth", null);

  return async (request, reply) => {
    try {
      request.auth = await deps.authentication.authenticate(extractBearerToken(request.headers.authorization));
    } catch (error) {
      if (error instanceof AuthenticationError) {
        return reply
          .code(401)
          .header("WWW-Authenticate", "Bearer")
          .send({ error: "unauthorized", message: "Authentication failed" });
      }
      return reply
        .code(503)
        .send({ error: "service_unavailable", message: "Authentication is temporarily unavailable" });
    }
  };
}
