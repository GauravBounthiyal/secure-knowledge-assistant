import type { FastifyInstance } from "fastify";
import { checkDatabaseHealth } from "../database/health.js";
import type { Database } from "../database/pool.js";

/**
 * GET /health — unauthenticated, intended for Docker/orchestrator probes.
 * Returns only booleans: no versions, hostnames, or error details.
 */
export function registerHealthRoute(app: FastifyInstance, deps: { db: Database }): void {
  app.get("/health", async (_request, reply) => {
    const checks = await checkDatabaseHealth(deps.db);
    const healthy = checks.database && checks.pgvector;
    return reply.code(healthy ? 200 : 503).send({
      status: healthy ? "ok" : "unavailable",
      checks,
    });
  });
}
