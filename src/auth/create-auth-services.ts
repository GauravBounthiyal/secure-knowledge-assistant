import { createAuditLogger } from "../audit/audit-logger.js";
import type { AuditLogger } from "../audit/audit.types.js";
import type { Database } from "../database/pool.js";
import type { Logger } from "../shared/logger.js";
import { createApiKeyRepository } from "./api-key.repository.js";
import { ApiKeyService } from "./api-key.service.js";
import { AuthenticationService } from "./authentication.service.js";

export interface AuthServices {
  authentication: AuthenticationService;
  apiKeys: ApiKeyService;
  audit: AuditLogger;
}

/**
 * Wires authentication, key management and auditing on one database. The REST API and the
 * MCP server both call this, so they share one authentication path.
 */
export function createAuthServices(db: Database, logger?: Logger): AuthServices {
  const repository = createApiKeyRepository();
  const audit = createAuditLogger(db, logger);
  return {
    authentication: new AuthenticationService({ db, repository, audit, ...(logger ? { logger } : {}) }),
    apiKeys: new ApiKeyService({ db, repository, audit }),
    audit,
  };
}
