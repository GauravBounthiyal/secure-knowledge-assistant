import { z } from "zod";
import { TEAMS, type Team } from "../shared/teams.js";
import type { AccessScope } from "./access-scope.js";

/**
 * Team names accepted when ISSUING a key. "general" (a caller with no HR/Finance access) is
 * stored as team `all`, which is the value the database constraints and AccessScope use.
 */
export const API_KEY_TEAM_INPUTS = ["hr", "finance", "general"] as const;
export type ApiKeyTeamInput = (typeof API_KEY_TEAM_INPUTS)[number];

const TEAM_BY_INPUT: Record<ApiKeyTeamInput, Team> = { hr: "hr", finance: "finance", general: "all" };

const teamInputSchema = z.enum(API_KEY_TEAM_INPUTS);

/** Validates an administrator-supplied team name and maps it to the stored team. */
export function parseApiKeyTeam(input: unknown): Team {
  return TEAM_BY_INPUT[teamInputSchema.parse(input)];
}

export const API_KEY_STATUSES = ["active", "revoked"] as const;
export type ApiKeyStatus = (typeof API_KEY_STATUSES)[number];

/** Validates rows read from the database before they are trusted. */
export const apiKeyRowSchema = z.object({
  id: z.uuid(),
  team: z.enum(TEAMS),
  status: z.enum(API_KEY_STATUSES),
  created_at: z.date(),
  revoked_at: z.date().nullable(),
});

/**
 * Public view of a stored key. It deliberately has no hash field: the hash never leaves the
 * repository, so it cannot reach a log line, an API response or a CLI printout.
 */
export interface ApiKeyRecord {
  id: string;
  team: Team;
  status: ApiKeyStatus;
  createdAt: Date;
  revokedAt: Date | null;
}

/** Returned once, when a key is created. `apiKey` is the only copy of the plaintext. */
export interface CreatedApiKey {
  id: string;
  team: Team;
  createdAt: Date;
  /** Plaintext key. Show it to the administrator once; it is never stored or retrievable. */
  apiKey: string;
}

export type RevokeResult = "revoked" | "already_revoked" | "not_found";

/** What a successful authentication produces for downstream handlers (REST, MCP). */
export interface AuthContext {
  readonly keyId: string;
  readonly team: Team;
  /** The only way to search knowledge. Issued by the AuthenticationService alone. */
  readonly scope: AccessScope;
}
