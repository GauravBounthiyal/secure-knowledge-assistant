import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import * as authPublicApi from "../../src/auth/index.js";
import { assertAccessScope, createAccessScope } from "../../src/auth/access-scope.js";

/**
 * Compile-time branding is not a runtime boundary, so this suite pins down the real
 * invariant: in production code, only the AuthenticationService can create an AccessScope.
 */
const srcDir = join(import.meta.dirname, "../../src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

/** Code without comments, so documentation can mention names without tripping the scan. */
const code = (file: string): string =>
  readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

const FILES_ALLOWED_TO_ISSUE_SCOPES = [`auth${sep}access-scope.ts`, `auth${sep}authentication.service.ts`];

describe("AccessScope authentication boundary", () => {
  it("is not exported by the public auth module", () => {
    expect(Object.keys(authPublicApi)).not.toContain("createAccessScope");
    expect(Object.keys(authPublicApi).sort()).toEqual(
      [
        "ApiKeyService",
        "AuthenticationError",
        "AuthenticationService",
        "AuthenticationUnavailableError",
        "assertAccessScope",
        "canRead",
        "createAuthServices",
      ].sort(),
    );
  });

  it("is only used by authentication.service.ts in production code (no other module can mint a scope)", () => {
    const offenders = sourceFiles(srcDir)
      .map((file) => ({ file: relative(srcDir, file), text: code(file) }))
      .filter(({ text }) => /\bcreateAccessScope\b/.test(text))
      .map(({ file }) => file)
      .filter((file) => !FILES_ALLOWED_TO_ISSUE_SCOPES.includes(file));
    expect(offenders).toEqual([]);
  });

  it("is only required (never built from a team string) by the knowledge layer", () => {
    for (const file of ["knowledge/knowledge.service.ts", "knowledge/retrieval/retrieval.service.ts"]) {
      const text = code(join(srcDir, file));
      expect(text, file).toMatch(/assertAccessScope/);
      expect(text, file).not.toMatch(/createAccessScope/);
      expect(text, file).not.toMatch(/\bteam:\s*Team\b/);
    }
  });

  it("rejects objects that merely look like a scope, whatever their source", () => {
    const lookalikes: unknown[] = [
      { team: "hr", allowedTeams: ["hr", "finance", "all"] },
      JSON.parse('{"team":"hr","allowedTeams":["hr","all"]}'), // as if parsed from a request body
      Object.freeze({ team: "all", allowedTeams: Object.freeze(["hr", "finance", "all"]) }),
      Object.create(createAccessScope("hr")), // inherits a real scope via its prototype
      structuredClone(createAccessScope("hr")), // copy of a real scope
      { ...createAccessScope("hr") }, // spread copy of a real scope
      "hr",
      ["hr"],
      null,
      undefined,
      42,
    ];
    for (const value of lookalikes) {
      expect(() => assertAccessScope(value as never), JSON.stringify(value)).toThrow(/issued by authentication/);
    }
  });

  it("issues only immutable scopes for known teams", () => {
    const scope = createAccessScope("finance");
    expect(Object.isFrozen(scope)).toBe(true);
    expect(Object.isFrozen(scope.allowedTeams)).toBe(true);
    expect(() => {
      (scope as { team: string }).team = "hr";
    }).toThrow();
    for (const team of ["admin", "", "ALL", "hr,finance", "*"]) {
      expect(() => createAccessScope(team as never), team).toThrow();
    }
  });
});
