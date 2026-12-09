import { parseArgs } from "node:util";
import { ZodError } from "zod";
import { loadConfig } from "../config/index.js";
import { createDatabase } from "../database/pool.js";
import { consoleLogger } from "../shared/logger.js";
import { API_KEY_TEAM_INPUTS, parseApiKeyTeam } from "./api-key.types.js";
import { createAuthServices } from "./create-auth-services.js";

/**
 * ADMINISTRATIVE command-line tool for API keys. It runs as an operator with access to the
 * database; there is deliberately no HTTP route or MCP tool for key management.
 *
 *   npm run keys:create -- --team hr|finance|general
 *   npm run keys:revoke -- --id <key id>
 *
 * Plaintext keys are printed to the terminal once and are never logged or stored.
 */
const USAGE = [
  "Usage:",
  `  npm run keys:create -- --team <${API_KEY_TEAM_INPUTS.join("|")}>`,
  "  npm run keys:revoke -- --id <key id>",
].join("\n");

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { team: { type: "string" }, id: { type: "string" } },
  });
  const command = positionals[0];

  if (command !== "create" && command !== "revoke") {
    console.error(USAGE);
    return 2;
  }

  // Validate input before touching the database.
  let team: ReturnType<typeof parseApiKeyTeam> | undefined;
  if (command === "create") {
    try {
      team = parseApiKeyTeam(values.team);
    } catch {
      console.error(`--team must be one of: ${API_KEY_TEAM_INPUTS.join(", ")}\n${USAGE}`);
      return 2;
    }
  } else if (!values.id) {
    console.error(`--id is required\n${USAGE}`);
    return 2;
  }

  const config = loadConfig();
  const db = createDatabase(config.databaseUrl);
  try {
    const { apiKeys } = createAuthServices(db, consoleLogger);

    if (command === "create" && team) {
      const created = await apiKeys.create(team);
      console.log("API key created.");
      console.log(`  Key ID:  ${created.id}`);
      console.log(`  Team:    ${values.team} (document access: ${team === "all" ? "all" : `${team}, all`})`);
      console.log(`  API key: ${created.apiKey}`);
      console.log("\nCopy the key now and store it securely. It is not stored anywhere and cannot be shown again.");
      return 0;
    }

    const result = await apiKeys.revoke(values.id as string);
    if (result === "not_found") {
      console.error("No API key with that id.");
      return 1;
    }
    console.log(result === "revoked" ? "API key revoked." : "API key was already revoked.");
    return 0;
  } catch (error) {
    if (error instanceof ZodError) {
      console.error(`--id must be a key id (UUID)\n${USAGE}`);
      return 2;
    }
    throw error;
  } finally {
    await db.close();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
