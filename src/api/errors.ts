import type { FastifyError, FastifyInstance } from "fastify";
import { AgentTimeoutError } from "../agent/errors.js";
import { KnowledgeServiceError } from "../knowledge/knowledge.service.js";
import { LlmError } from "../llm/llm.types.js";

/** Every error body has this shape: a stable code and a fixed, non-revealing message. */
export interface ErrorBody {
  error: string;
  message: string;
}

function isClientError(error: unknown): error is FastifyError & { statusCode: number } {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === "number" && status >= 400 && status < 500;
}

/**
 * One consistent error contract for the whole API:
 *   400 invalid_request (malformed JSON, wrong content type, failed validation)
 *   401 unauthorized / 503 service_unavailable (from the authentication hook)
 *   404 not_found
 *   503 service_unavailable (a dependency is down: query embedding, or the LLM provider/deadline)
 *   500 internal_error (anything else)
 * Responses never contain stack traces, messages from libraries, SQL, hostnames or input text.
 */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ error: "not_found", message: "Not found" } satisfies ErrorBody);
  });

  app.setErrorHandler((error, request, reply) => {
    if (isClientError(error)) {
      // Framework-level client errors: bad JSON, unsupported media type, payload too large.
      return reply
        .code(error.statusCode)
        .send({ error: "invalid_request", message: "The request is invalid" } satisfies ErrorBody);
    }
    if (error instanceof KnowledgeServiceError) {
      request.log.error({ errorName: error.name, code: error.code }, "knowledge service unavailable");
      return reply
        .code(503)
        .send({ error: "service_unavailable", message: "The knowledge service is temporarily unavailable" } satisfies ErrorBody);
    }
    if (error instanceof LlmError || error instanceof AgentTimeoutError) {
      // Provider outage, quota, timeout or unusable model output. Never turned into an answer, and
      // the provider's own message (which can echo request details) is never returned or logged.
      request.log.error(
        { errorName: error.name, ...(error instanceof LlmError ? { code: error.code } : {}) },
        "answer service unavailable",
      );
      return reply
        .code(503)
        .send({ error: "service_unavailable", message: "The answer service is temporarily unavailable" } satisfies ErrorBody);
    }
    // Log the error type only: messages can contain query text or infrastructure details.
    request.log.error({ errorName: error instanceof Error ? error.name : "unknown" }, "unhandled error");
    return reply.code(500).send({ error: "internal_error", message: "Internal server error" } satisfies ErrorBody);
  });
}
