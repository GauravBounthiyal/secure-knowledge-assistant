import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ApiKeyService,
  API_KEY_PREFIX,
  API_KEY_RANDOM_BYTES,
  generateApiKey,
  hashApiKey,
  isWellFormedApiKey,
} from "../../src/auth/api-key.service.js";
import { parseApiKeyTeam } from "../../src/auth/api-key.types.js";
import { createFakeApiKeyRepository, createMemoryAudit, unusedDatabase } from "../helpers/auth.js";

function build(generateKey?: () => string) {
  const fake = createFakeApiKeyRepository();
  const { audit, events } = createMemoryAudit();
  const service = new ApiKeyService({
    db: unusedDatabase,
    repository: fake.repository,
    audit,
    ...(generateKey ? { generateKey } : {}),
  });
  return { service, events, ...fake };
}

describe("API key generation", () => {
  it("uses at least 32 bytes of entropy and a recognisable, well-formed format", () => {
    expect(API_KEY_RANDOM_BYTES).toBeGreaterThanOrEqual(32);
    const key = generateApiKey();
    expect(key.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(isWellFormedApiKey(key)).toBe(true);
    // base64url of 32 bytes is 43 characters (256 bits) after the prefix.
    expect(Buffer.from(key.slice(API_KEY_PREFIX.length), "base64url")).toHaveLength(32);
  });

  it("is random: 5,000 keys are all different and use the whole base64url alphabet", () => {
    const keys = Array.from({ length: 5000 }, () => generateApiKey());
    expect(new Set(keys).size).toBe(5000);
    const characters = new Set(keys.flatMap((key) => [...key.slice(API_KEY_PREFIX.length)]));
    expect(characters.size).toBeGreaterThanOrEqual(60);
  });

  it("hashes with SHA-256 as 64 lowercase hex characters, deterministically", () => {
    const key = generateApiKey();
    expect(hashApiKey(key)).toBe(createHash("sha256").update(key).digest("hex"));
    expect(hashApiKey(key)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashApiKey(key)).toBe(hashApiKey(key));
    expect(hashApiKey(key)).not.toBe(hashApiKey(generateApiKey()));
  });

  it("recognises only well-formed keys", () => {
    for (const bad of [
      "",
      "ska_",
      "ska_short",
      `ska_${"A".repeat(42)}`,
      `ska_${"A".repeat(44)}`,
      `ska_${"A".repeat(42)}!`,
      `xxx_${"A".repeat(43)}`,
      ` ska_${"A".repeat(43)}`,
      `ska_${"A".repeat(43)}\n`,
      null,
      undefined,
      42,
      {},
      ["ska_" + "A".repeat(43)],
    ]) {
      expect(isWellFormedApiKey(bad), String(bad)).toBe(false);
    }
    expect(isWellFormedApiKey(`ska_${"A".repeat(43)}`)).toBe(true);
  });
});

describe("team names for issuing keys", () => {
  it("maps general to the stored team `all` and rejects everything else", () => {
    expect(parseApiKeyTeam("hr")).toBe("hr");
    expect(parseApiKeyTeam("finance")).toBe("finance");
    expect(parseApiKeyTeam("general")).toBe("all");
    for (const bad of ["all", "HR", "admin", "", undefined, null, "hr,finance"]) {
      expect(() => parseApiKeyTeam(bad), String(bad)).toThrow();
    }
  });
});

describe("ApiKeyService.create", () => {
  it("returns the plaintext key once and persists only its SHA-256 hash", async () => {
    const { service, rows } = build();
    const created = await service.create("hr");

    expect(isWellFormedApiKey(created.apiKey)).toBe(true);
    expect(created.team).toBe("hr");
    expect([...rows.keys()]).toEqual([hashApiKey(created.apiKey)]);
    // Nothing that is persisted contains the plaintext.
    expect(JSON.stringify([...rows.values()])).not.toContain(created.apiKey);
  });

  it("never exposes the hash in what it returns", async () => {
    const { service } = build();
    const created = await service.create("finance");
    expect(Object.keys(created).sort()).toEqual(["apiKey", "createdAt", "id", "team"]);
    expect(JSON.stringify(created)).not.toContain(hashApiKey(created.apiKey));
  });

  it("creates distinct keys for the same team", async () => {
    const { service, rows } = build();
    const first = await service.create("all");
    const second = await service.create("all");
    expect(first.apiKey).not.toBe(second.apiKey);
    expect(first.id).not.toBe(second.id);
    expect(rows.size).toBe(2);
  });

  it("handles a duplicate hash by generating another key", async () => {
    const duplicate = generateApiKey();
    const fresh = generateApiKey();
    const sequence = [duplicate, duplicate, fresh];
    const { service, rows } = build(() => sequence.shift() as string);

    await service.create("hr"); // consumes the first `duplicate`
    const created = await service.create("hr"); // `duplicate` collides, then `fresh` succeeds
    expect(created.apiKey).toBe(fresh);
    expect(rows.size).toBe(2);
  });

  it("gives up with an error (and stores nothing) if it keeps colliding", async () => {
    const duplicate = generateApiKey();
    const { service, rows, events } = build(() => duplicate);
    await service.create("hr");
    await expect(service.create("hr")).rejects.toThrow(/unique API key/);
    expect(rows.size).toBe(1);
    expect(events.at(-1)).toMatchObject({ operation: "api_key.create", outcome: "error", team: "hr" });
  });

  it("rejects an unknown team", async () => {
    const { service, rows } = build();
    await expect(service.create("admin" as never)).rejects.toThrow();
    expect(rows.size).toBe(0);
  });

  it("audits creation with the team and outcome only, never the key or hash", async () => {
    const { service, events } = build();
    const created = await service.create("finance");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ operation: "api_key.create", outcome: "success", team: "finance" });
    expect(Object.keys(events[0] as object).sort()).toEqual(["latencyMs", "operation", "outcome", "team"]);
    const text = JSON.stringify(events);
    expect(text).not.toContain(created.apiKey);
    expect(text).not.toContain(hashApiKey(created.apiKey));
  });
});

describe("ApiKeyService.revoke", () => {
  it("revokes an active key, idempotently", async () => {
    const { service, rows } = build();
    const created = await service.create("hr");
    expect(await service.revoke(created.id)).toBe("revoked");
    expect([...rows.values()][0]?.record.status).toBe("revoked");
    expect(await service.revoke(created.id)).toBe("already_revoked");
  });

  it("reports an unknown id, and rejects input that is not a key id", async () => {
    const { service, events } = build();
    expect(await service.revoke("00000000-0000-4000-8000-000000000000")).toBe("not_found");
    expect(events.at(-1)).toMatchObject({ operation: "api_key.revoke", outcome: "denied" });
    for (const bad of ["", "not-a-uuid", "1; DROP TABLE api_keys", generateApiKey()]) {
      await expect(service.revoke(bad), bad).rejects.toThrow();
    }
  });
});
