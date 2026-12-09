import { z } from "zod";
import type { Queryable } from "../database/pool.js";
import { silentLogger, type Logger } from "../shared/logger.js";
import { TEAMS } from "../shared/teams.js";
import { AUDIT_OPERATIONS, AUDIT_OUTCOMES, type AuditLogger } from "./audit.types.js";

const auditEventSchema = z.strictObject({
  operation: z.enum(AUDIT_OPERATIONS),
  outcome: z.enum(AUDIT_OUTCOMES),
  team: z.enum(TEAMS).nullable(),
  latencyMs: z.number().finite().min(0),
});

/**
 * Writes audit events to the `audit_logs` table (timestamp comes from the database).
 *
 * Writing is best-effort: if the insert fails, the failure is logged (error name only) and
 * the audited operation is unaffected. The strict schema rejects any extra field, so a
 * caller cannot smuggle a key, query or document detail into the audit trail.
 */
export function createAuditLogger(db: Queryable, logger: Logger = silentLogger): AuditLogger {
  return {
    async record(event) {
      try {
        const parsed = auditEventSchema.parse(event);
        await db.query(
          `INSERT INTO audit_logs (team, tool, outcome, latency_ms) VALUES ($1, $2, $3, $4)`,
          [parsed.team, parsed.operation, parsed.outcome, Math.round(parsed.latencyMs)],
        );
      } catch (error) {
        logger.error(
          { errorName: error instanceof Error ? error.name : "unknown" },
          "audit event could not be recorded",
        );
      }
    },
  };
}

/** For callers that need no audit trail (unit tests, one-off scripts). */
export const noopAuditLogger: AuditLogger = { async record() {} };
