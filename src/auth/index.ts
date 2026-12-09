/**
 * Public surface of the auth module, for REST and MCP code.
 *
 * `createAccessScope` is deliberately NOT exported here: an AccessScope can only be obtained
 * from `AuthenticationService.authenticate()`. (tests/auth/access-scope-boundary.test.ts
 * checks this barrel and every production import of the factory.)
 */
export { assertAccessScope, canRead, type AccessScope } from "./access-scope.js";
export type { ApiKeyRecord, ApiKeyStatus, AuthContext, CreatedApiKey, RevokeResult } from "./api-key.types.js";
export { ApiKeyService } from "./api-key.service.js";
export {
  AuthenticationError,
  AuthenticationService,
  AuthenticationUnavailableError,
  type Authenticator,
} from "./authentication.service.js";
export { createAuthServices, type AuthServices } from "./create-auth-services.js";
