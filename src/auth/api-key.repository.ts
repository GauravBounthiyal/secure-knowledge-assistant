import type { Queryable } from "../database/pool.js";
import type { Team } from "../shared/teams.js";
import { apiKeyRowSchema, type ApiKeyRecord, type RevokeResult } from "./api-key.types.js";

/** Never selects key_hash: callers cannot receive a hash, only the key's id, team and status. */
const RETURNED_COLUMNS = "id, team, status, created_at, revoked_at";

function toRecord(row: unknown): ApiKeyRecord {
  const parsed = apiKeyRowSchema.parse(row);
  return {
    id: parsed.id,
    team: parsed.team,
    status: parsed.status,
    createdAt: parsed.created_at,
    revokedAt: parsed.revoked_at,
  };
}

/** Persistence for API keys. Takes a `Queryable` so callers control transactions. All SQL is parameterized. */
export interface ApiKeyRepository {
  /** Stores a new active key. Returns null (and stores nothing) if that hash already exists. */
  insert(q: Queryable, input: { keyHash: string; team: Team }): Promise<ApiKeyRecord | null>;
  /** The key with this SHA-256 hash, in any status, or null. */
  findByHash(q: Queryable, keyHash: string): Promise<ApiKeyRecord | null>;
  /** Marks an active key revoked. Idempotent; never un-revokes. */
  revoke(q: Queryable, id: string): Promise<RevokeResult>;
}

export function createApiKeyRepository(): ApiKeyRepository {
  return {
    async insert(q, { keyHash, team }) {
      const { rows } = await q.query(
        `INSERT INTO api_keys (key_hash, team) VALUES ($1, $2)
         ON CONFLICT (key_hash) DO NOTHING
         RETURNING ${RETURNED_COLUMNS}`,
        [keyHash, team],
      );
      return rows[0] === undefined ? null : toRecord(rows[0]);
    },

    async findByHash(q, keyHash) {
      const { rows } = await q.query(`SELECT ${RETURNED_COLUMNS} FROM api_keys WHERE key_hash = $1`, [keyHash]);
      return rows[0] === undefined ? null : toRecord(rows[0]);
    },

    async revoke(q, id) {
      const updated = await q.query(
        `UPDATE api_keys SET status = 'revoked', revoked_at = now()
         WHERE id = $1::uuid AND status = 'active'
         RETURNING id`,
        [id],
      );
      if (updated.rows.length > 0) return "revoked";
      const existing = await q.query("SELECT 1 FROM api_keys WHERE id = $1::uuid", [id]);
      return existing.rows.length > 0 ? "already_revoked" : "not_found";
    },
  };
}
