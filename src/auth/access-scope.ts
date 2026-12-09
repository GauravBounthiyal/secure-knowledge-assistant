import { TEAMS, type Team } from "../shared/teams.js";

/**
 * Which document teams each authenticated team may read:
 *   hr      -> hr + all
 *   finance -> finance + all
 *   all     -> all only (a "general" caller)
 * This is the single source of truth for team-based document access.
 */
const READABLE_TEAMS: Record<Team, readonly Team[]> = {
  hr: ["hr", "all"],
  finance: ["finance", "all"],
  all: ["all"],
};

declare const accessScopeBrand: unique symbol;

/**
 * The set of document teams one caller may read. Every search requires one, and the only
 * production code that creates one is the AuthenticationService, after it has verified an
 * API key. A search therefore cannot run without an authenticated identity, and cannot be
 * run for "everyone".
 *
 * Two layers protect this: the compile-time brand, and a runtime registry (below) that
 * rejects look-alike objects, e.g. one built from request JSON or by untyped code.
 */
export interface AccessScope {
  readonly [accessScopeBrand]: true;
  /** The authenticated team (from the API key, never from request text). */
  readonly team: Team;
  /** Document teams this caller may read; used directly in SQL `team = ANY(...)`. */
  readonly allowedTeams: readonly Team[];
}

// Scopes issued by this module. Guards against hand-built objects, including from untyped code.
const issuedScopes = new WeakSet<object>();

/**
 * @internal AUTHENTICATION BOUNDARY. Creates the access scope for a team that has ALREADY been
 * authenticated. Do not call this with a team from a request, question, query string or tool
 * argument. It is intentionally not exported from `src/auth/index.ts`, and
 * tests/auth/access-scope-boundary.test.ts fails if any production module other than
 * `authentication.service.ts` imports it. Throws for any value that is not a known team.
 */
export function createAccessScope(team: Team): AccessScope {
  if (!(TEAMS as readonly string[]).includes(team)) {
    throw new Error("unknown team: refusing to create an access scope");
  }
  const scope = Object.freeze({
    team,
    allowedTeams: Object.freeze([...READABLE_TEAMS[team]]),
  }) as unknown as AccessScope;
  issuedScopes.add(scope);
  return scope;
}

/** Throws unless `scope` was issued by createAccessScope. Called at the start of every search. */
export function assertAccessScope(scope: AccessScope): void {
  if (typeof scope !== "object" || scope === null || !issuedScopes.has(scope)) {
    throw new Error("search requires an access scope issued by authentication");
  }
}

export function canRead(scope: AccessScope, documentTeam: string): boolean {
  assertAccessScope(scope);
  return (scope.allowedTeams as readonly string[]).includes(documentTeam);
}
