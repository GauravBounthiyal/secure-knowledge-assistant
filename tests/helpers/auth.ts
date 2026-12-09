import { randomUUID } from "node:crypto";
import type { AuditEvent, AuditLogger } from "../../src/audit/audit.types.js";
import type { ApiKeyRepository } from "../../src/auth/api-key.repository.js";
import type { ApiKeyRecord } from "../../src/auth/api-key.types.js";
import type { Database } from "../../src/database/pool.js";
import type { Logger } from "../../src/shared/logger.js";

/** In-memory ApiKeyRepository. `rows` is exactly what would be persisted (hash + metadata). */
export function createFakeApiKeyRepository() {
  const rows = new Map<string, { keyHash: string; record: ApiKeyRecord }>(); // by key hash
  const lookups: string[] = [];

  const repository: ApiKeyRepository = {
    async insert(_q, { keyHash, team }) {
      if (rows.has(keyHash)) return null;
      const record: ApiKeyRecord = {
        id: randomUUID(),
        team,
        status: "active",
        createdAt: new Date(),
        revokedAt: null,
      };
      rows.set(keyHash, { keyHash, record });
      return { ...record };
    },
    async findByHash(_q, keyHash) {
      lookups.push(keyHash);
      const row = rows.get(keyHash);
      return row ? { ...row.record } : null;
    },
    async revoke(_q, id) {
      for (const row of rows.values()) {
        if (row.record.id !== id) continue;
        if (row.record.status === "revoked") return "already_revoked";
        row.record = { ...row.record, status: "revoked", revokedAt: new Date() };
        return "revoked";
      }
      return "not_found";
    },
  };
  return { repository, rows, lookups };
}

export function createMemoryAudit() {
  const events: AuditEvent[] = [];
  const audit: AuditLogger = {
    async record(event) {
      events.push({ ...event });
    },
  };
  return { audit, events };
}

/** A logger that keeps everything it is given, so tests can search it for secrets. */
export function createCapturingLogger() {
  const lines: string[] = [];
  const write = (level: string) => (fields: Record<string, unknown>, message: string) => {
    lines.push(`${level} ${message} ${JSON.stringify(fields)}`);
  };
  const logger: Logger = { info: write("info"), warn: write("warn"), error: write("error") };
  return { logger, lines, text: () => lines.join("\n") };
}

/** A Database stand-in for unit tests: any real use is a bug. */
export const unusedDatabase: Database = {
  query: async () => {
    throw new Error("the database must not be used in this test");
  },
  transaction: async () => {
    throw new Error("the database must not be used in this test");
  },
  close: async () => {},
};
