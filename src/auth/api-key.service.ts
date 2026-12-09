import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { AuditLogger } from "../audit/audit.types.js";
import type { Database } from "../database/pool.js";
import type { Team } from "../shared/teams.js";
import { TEAMS } from "../shared/teams.js";
import type { ApiKeyRepository } from "./api-key.repository.js";
import type { CreatedApiKey, RevokeResult } from "./api-key.types.js";

/** Recognisable prefix so leaked keys are easy to find with secret scanners. */
export const API_KEY_PREFIX = "ska_";
/** 32 random bytes = 256 bits of entropy, from the operating system's CSPRNG. */
export const API_KEY_RANDOM_BYTES = 32;
/** base64url of 32 bytes is exactly 43 characters. */
const API_KEY_PATTERN = /^ska_[A-Za-z0-9_-]{43}$/;

/** Generates a new key: `ska_` + 32 cryptographically random bytes, base64url-encoded. */
export function generateApiKey(): string {
  return `${API_KEY_PREFIX}${randomBytes(API_KEY_RANDOM_BYTES).toString("base64url")}`;
}

/**
 * SHA-256 hex digest of a key; the only form that is stored. A fast unsalted hash is
 * appropriate here because the key is 256 bits of randomness (nothing to brute-force or
 * look up in a rainbow table), unlike a human-chosen password.
 */
export function hashApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey, "utf8").digest("hex");
}

export function isWellFormedApiKey(value: unknown): value is string {
  return typeof value === "string" && API_KEY_PATTERN.test(value);
}

const teamSchema = z.enum(TEAMS);
const keyIdSchema = z.uuid();
/** A freshly generated key can only collide with an existing one by astronomical bad luck. */
const MAX_GENERATION_ATTEMPTS = 3;

export interface ApiKeyServiceDeps {
  db: Database;
  repository: ApiKeyRepository;
  audit: AuditLogger;
  /** Replaceable for tests only. */
  generateKey?: () => string;
}

/**
 * Administrative key management. It is used by the `keys:*` CLI only and is not
 * reachable from any HTTP route or MCP tool.
 */
export class ApiKeyService {
  private readonly generateKey: () => string;

  constructor(private readonly deps: ApiKeyServiceDeps) {
    this.generateKey = deps.generateKey ?? generateApiKey;
  }

  /** Creates an active key for `team`. The plaintext is in the result and nowhere else. */
  async create(team: Team): Promise<CreatedApiKey> {
    const validTeam = teamSchema.parse(team);
    const started = performance.now();
    try {
      for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt += 1) {
        const apiKey = this.generateKey();
        const record = await this.deps.repository.insert(this.deps.db, {
          keyHash: hashApiKey(apiKey),
          team: validTeam,
        });
        if (record) {
          await this.audit("api_key.create", "success", validTeam, started);
          return { id: record.id, team: record.team, createdAt: record.createdAt, apiKey };
        }
      }
      throw new Error("could not generate a unique API key");
    } catch (error) {
      await this.audit("api_key.create", "error", validTeam, started);
      throw error;
    }
  }

  /** Revokes a key by its id (never by the key itself). Takes effect on the next request. */
  async revoke(id: string): Promise<RevokeResult> {
    const keyId = keyIdSchema.parse(id);
    const started = performance.now();
    try {
      const result = await this.deps.repository.revoke(this.deps.db, keyId);
      await this.audit("api_key.revoke", result === "not_found" ? "denied" : "success", null, started);
      return result;
    } catch (error) {
      await this.audit("api_key.revoke", "error", null, started);
      throw error;
    }
  }

  private audit(
    operation: "api_key.create" | "api_key.revoke",
    outcome: "success" | "denied" | "error",
    team: Team | null,
    started: number,
  ): Promise<void> {
    return this.deps.audit.record({ operation, outcome, team, latencyMs: performance.now() - started });
  }
}
