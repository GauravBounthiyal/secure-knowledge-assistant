import type { AuditLogger } from "../audit/audit.types.js";
import type { Queryable } from "../database/pool.js";
import { silentLogger, type Logger } from "../shared/logger.js";
import type { ApiKeyRepository } from "./api-key.repository.js";
import { hashApiKey, isWellFormedApiKey } from "./api-key.service.js";
import type { AuthContext } from "./api-key.types.js";
// The one production module allowed to create an AccessScope (enforced by an architecture test).
import { createAccessScope } from "./access-scope.js";

/**
 * Authentication failed. The message is the same for a missing, malformed, unknown or
 * revoked key, so a caller cannot learn which one it was (or whether a key exists).
 */
export class AuthenticationError extends Error {
  constructor() {
    super("Authentication failed");
    this.name = "AuthenticationError";
  }
}

/** A dependency (e.g. the database) failed. Access is denied; callers should answer 503, not 401. */
export class AuthenticationUnavailableError extends Error {
  constructor() {
    super("Authentication is temporarily unavailable");
    this.name = "AuthenticationUnavailableError";
  }
}

export interface AuthenticationServiceDeps {
  db: Queryable;
  repository: ApiKeyRepository;
  audit: AuditLogger;
  logger?: Logger;
}

/** What REST and MCP need from authentication; lets them be tested with a fake. */
export interface Authenticator {
  authenticate(rawKey: unknown): Promise<AuthContext>;
}

/**
 * Turns a raw API key into an authenticated AccessScope. Independent of Fastify and MCP.
 *
 *   validate format -> SHA-256 -> look up hash -> must exist and be active -> issue scope
 *
 * Every call checks the database, with no caching, so a revoked key stops working on its
 * next request. Any failure, including database errors, yields no AccessScope (fail closed).
 */
export class AuthenticationService implements Authenticator {
  private readonly logger: Logger;

  constructor(private readonly deps: AuthenticationServiceDeps) {
    this.logger = deps.logger ?? silentLogger;
  }

  async authenticate(rawKey: unknown): Promise<AuthContext> {
    const started = performance.now();
    try {
      const context = await this.verify(rawKey);
      await this.deps.audit.record({
        operation: "authenticate",
        outcome: "success",
        team: context.team,
        latencyMs: performance.now() - started,
      });
      return context;
    } catch (error) {
      if (error instanceof AuthenticationError) {
        await this.recordFailure("denied", started);
        throw new AuthenticationError();
      }
      // Log the error type only: messages from drivers can echo query values.
      this.logger.error(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "authentication could not be completed",
      );
      await this.recordFailure("error", started);
      throw new AuthenticationUnavailableError();
    }
  }

  private async verify(rawKey: unknown): Promise<AuthContext> {
    if (!isWellFormedApiKey(rawKey)) throw new AuthenticationError();

    const record = await this.deps.repository.findByHash(this.deps.db, hashApiKey(rawKey));
    if (record === null || record.status !== "active" || record.revokedAt !== null) {
      throw new AuthenticationError();
    }

    return Object.freeze({
      keyId: record.id,
      team: record.team,
      scope: createAccessScope(record.team),
    });
  }

  private recordFailure(outcome: "denied" | "error", started: number): Promise<void> {
    return this.deps.audit.record({
      operation: "authenticate",
      outcome,
      team: null,
      latencyMs: performance.now() - started,
    });
  }
}
