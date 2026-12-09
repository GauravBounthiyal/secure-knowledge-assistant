import { describe, expect, it } from "vitest";
import { assertAccessScope, canRead } from "../../src/auth/access-scope.js";
import { ApiKeyService, generateApiKey, hashApiKey } from "../../src/auth/api-key.service.js";
import type { ApiKeyRepository } from "../../src/auth/api-key.repository.js";
import {
  AuthenticationError,
  AuthenticationService,
  AuthenticationUnavailableError,
} from "../../src/auth/authentication.service.js";
import type { Team } from "../../src/shared/teams.js";
import {
  createCapturingLogger,
  createFakeApiKeyRepository,
  createMemoryAudit,
  unusedDatabase,
} from "../helpers/auth.js";

function build(repositoryOverride?: ApiKeyRepository) {
  const fake = createFakeApiKeyRepository();
  const { audit, events } = createMemoryAudit();
  const capture = createCapturingLogger();
  const repository = repositoryOverride ?? fake.repository;
  const authentication = new AuthenticationService({ db: unusedDatabase, repository, audit, logger: capture.logger });
  const keys = new ApiKeyService({ db: unusedDatabase, repository: fake.repository, audit, });
  return { authentication, keys, events, capture, ...fake };
}

const failure = (promise: Promise<unknown>): Promise<unknown> => promise.catch((error: unknown) => error);

describe("authentication: valid keys", () => {
  it.each([
    ["hr", "hr", ["hr", "all"]],
    ["finance", "finance", ["finance", "all"]],
    ["all", "general", ["all"]],
  ] as [Team, string, Team[]][])("authenticates a %s key (%s) and issues the matching scope", async (team, _label, readable) => {
    const { authentication, keys } = build();
    const created = await keys.create(team);

    const context = await authentication.authenticate(created.apiKey);

    expect(context.team).toBe(team);
    expect(context.keyId).toBe(created.id);
    expect(context.scope.team).toBe(team);
    expect(context.scope.allowedTeams).toEqual(readable);
    expect(() => assertAccessScope(context.scope)).not.toThrow(); // an issued scope
    expect(Object.isFrozen(context)).toBe(true);
  });

  it("looks the key up by its hash, never by the plaintext", async () => {
    const { authentication, keys, lookups } = build();
    const created = await keys.create("hr");
    await authentication.authenticate(created.apiKey);
    expect(lookups).toEqual([hashApiKey(created.apiKey)]);
  });
});

describe("authentication: failures", () => {
  async function failingInputs() {
    const ctx = build();
    const revoked = await ctx.keys.create("hr");
    await ctx.keys.revoke(revoked.id);
    const cases: [string, unknown][] = [
      ["missing (undefined)", undefined],
      ["missing (null)", null],
      ["empty", ""],
      ["malformed", "not-a-key"],
      ["wrong prefix", `sk_${"A".repeat(43)}`],
      ["wrong length", `ska_${"A".repeat(10)}`],
      ["not a string", { key: generateApiKey() }],
      ["well-formed but unknown", generateApiKey()],
      ["revoked", revoked.apiKey],
    ];
    return { ctx, cases };
  }

  it("rejects missing, malformed, unknown and revoked keys with the same AuthenticationError", async () => {
    const { ctx, cases } = await failingInputs();
    const outcomes = [];
    for (const [label, input] of cases) {
      const error = await failure(ctx.authentication.authenticate(input));
      expect(error, label).toBeInstanceOf(AuthenticationError);
      outcomes.push({ name: (error as Error).name, message: (error as Error).message, own: Object.keys(error as object) });
    }
    // Indistinguishable to the caller: one message, one error type, no extra properties.
    expect(new Set(outcomes.map((o) => JSON.stringify(o))).size).toBe(1);
    expect(outcomes[0]?.message).toBe("Authentication failed");
  });

  it("never produces an AccessScope for a failed authentication", async () => {
    const { ctx, cases } = await failingInputs();
    for (const [label, input] of cases) {
      let result: unknown;
      try {
        result = await ctx.authentication.authenticate(input);
      } catch {
        result = undefined;
      }
      expect(result, label).toBeUndefined();
    }
  });

  it("rejects a revoked key even though it authenticated before, with no caching", async () => {
    const { authentication, keys } = build();
    const created = await keys.create("finance");
    await expect(authentication.authenticate(created.apiKey)).resolves.toMatchObject({ team: "finance" });
    await keys.revoke(created.id);
    await expect(authentication.authenticate(created.apiKey)).rejects.toBeInstanceOf(AuthenticationError);
  });

  it("does not query the database for keys that are malformed", async () => {
    const { authentication, lookups } = build();
    await failure(authentication.authenticate("garbage"));
    await failure(authentication.authenticate(undefined));
    expect(lookups).toEqual([]);
  });

  it("rejects a key whose stored row is inconsistent (revoked_at set while active)", async () => {
    const key = generateApiKey();
    const repository: ApiKeyRepository = {
      ...createFakeApiKeyRepository().repository,
      findByHash: async () => ({
        id: "5f0f2f0c-0000-4000-8000-000000000000",
        team: "hr",
        status: "active",
        createdAt: new Date(),
        revokedAt: new Date(),
      }),
    };
    await expect(build(repository).authentication.authenticate(key)).rejects.toBeInstanceOf(AuthenticationError);
  });

  it("fails closed when the database fails: no scope, and a distinct unavailable error, without details", async () => {
    const key = generateApiKey();
    const repository: ApiKeyRepository = {
      ...createFakeApiKeyRepository().repository,
      findByHash: async () => {
        throw new Error(`connect ECONNREFUSED postgres://ska:hunter2@db:5432/ska hash=${hashApiKey(key)}`);
      },
    };
    const { authentication, events, capture } = build(repository);

    const error = await failure(authentication.authenticate(key));
    expect(error).toBeInstanceOf(AuthenticationUnavailableError);
    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect((error as Error).message).not.toMatch(/ECONNREFUSED|hunter2|postgres/);
    expect(events).toEqual([expect.objectContaining({ operation: "authenticate", outcome: "error", team: null })]);
    // The driver's message (which could echo values) is not logged: only the error type.
    expect(capture.text()).not.toMatch(/hunter2|ECONNREFUSED/);
    expect(capture.text()).not.toContain(hashApiKey(key));
  });

  it("fails closed if the stored team is not a known team", async () => {
    const repository: ApiKeyRepository = {
      ...createFakeApiKeyRepository().repository,
      findByHash: async () => ({
        id: "5f0f2f0c-0000-4000-8000-000000000000",
        team: "admin" as Team,
        status: "active",
        createdAt: new Date(),
        revokedAt: null,
      }),
    };
    await expect(build(repository).authentication.authenticate(generateApiKey())).rejects.toBeInstanceOf(
      AuthenticationUnavailableError,
    );
  });
});

describe("authorization mapping", () => {
  const matrix: [Team, Record<Team, boolean>][] = [
    ["hr", { hr: true, finance: false, all: true }],
    ["finance", { hr: false, finance: true, all: true }],
    ["all", { hr: false, finance: false, all: true }],
  ];

  it.each(matrix)("a %s key may read exactly the documents its team allows", async (team, expected) => {
    const { authentication, keys } = build();
    const { scope } = await authentication.authenticate((await keys.create(team)).apiKey);
    for (const documentTeam of ["hr", "finance", "all"] as Team[]) {
      expect(canRead(scope, documentTeam), `${team} reading ${documentTeam}`).toBe(expected[documentTeam]);
    }
    expect(canRead(scope, "executive")).toBe(false);
  });
});

describe("audit and logging", () => {
  it("audits success with the team, failure without one, each with a controlled outcome and latency", async () => {
    const { authentication, keys, events } = build();
    const created = await keys.create("hr");
    events.length = 0;

    await authentication.authenticate(created.apiKey);
    await failure(authentication.authenticate(generateApiKey()));
    await failure(authentication.authenticate(undefined));

    expect(events).toEqual([
      { operation: "authenticate", outcome: "success", team: "hr", latencyMs: expect.any(Number) },
      { operation: "authenticate", outcome: "denied", team: null, latencyMs: expect.any(Number) },
      { operation: "authenticate", outcome: "denied", team: null, latencyMs: expect.any(Number) },
    ]);
    for (const event of events) expect(event.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("never puts a raw key or a key hash in audit events or logs, for success or failure", async () => {
    const { authentication, keys, events, capture } = build();
    const created = await keys.create("finance");
    const unknown = generateApiKey();
    await authentication.authenticate(created.apiKey);
    await failure(authentication.authenticate(unknown));

    const everything = JSON.stringify(events) + capture.text();
    for (const secret of [created.apiKey, hashApiKey(created.apiKey), unknown, hashApiKey(unknown)]) {
      expect(everything).not.toContain(secret);
    }
  });
});
