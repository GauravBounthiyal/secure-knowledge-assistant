import type { Team } from "../shared/teams.js";

/** Controlled vocabulary: operations that are audited. */
export const AUDIT_OPERATIONS = [
  "authenticate",
  "api_key.create",
  "api_key.revoke",
  "ask",
  "search_knowledge",
  "get_document_section",
  "list_sources",
] as const;
export type AuditOperation = (typeof AUDIT_OPERATIONS)[number];

/**
 * Controlled vocabulary: how an operation ended (also enforced by a CHECK on audit_logs.outcome).
 *   success - the operation was allowed and completed (for `ask`: an answer was generated)
 *   refused - `ask` only: the request was allowed but the agent declined to answer. The reason is
 *             deliberately not recorded (it could distinguish "missing" from "restricted")
 *   denied  - rejected by authentication or authorization (reason deliberately not recorded)
 *   error   - failed because a dependency failed; the caller was denied (fail closed)
 */
export const AUDIT_OUTCOMES = ["success", "refused", "denied", "error"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

/**
 * One audit record. The timestamp is assigned by the database.
 *
 * There is intentionally NO free-text field: no key, key hash, query text, document title,
 * document id or content can be written, because the type has nowhere to put them.
 */
export interface AuditEvent {
  operation: AuditOperation;
  outcome: AuditOutcome;
  /** Authenticated team when known; null for failed authentication. */
  team: Team | null;
  latencyMs: number;
}

/** Audit sink. `record` never throws: auditing must not break (or crash) the audited operation. */
export interface AuditLogger {
  record(event: AuditEvent): Promise<void>;
}
