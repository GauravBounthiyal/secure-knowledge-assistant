import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AskResult } from "../agent/ask.service.js";
import { getAuthContext, type AuthenticationHook } from "./authentication.js";
import type { AccessScope } from "../auth/access-scope.js";
import { MAX_QUERY_CHARS } from "../knowledge/knowledge.service.js";
import type { ErrorBody } from "./errors.js";

/**
 * The request body. The only input is the question: there is deliberately no field for a team,
 * role or scope, and any extra field (e.g. `team`) is ignored. The caller's scope comes only from
 * the API key.
 */
export const askBodySchema = z.object({
  question: z.string().trim().min(1, "question must not be empty").max(MAX_QUERY_CHARS, `question must be at most ${MAX_QUERY_CHARS} characters`),
});

export interface Asker {
  ask(scope: AccessScope, question: string): Promise<AskResult>;
}

/** POST /ask: authenticate -> validate -> AskService with the authenticated scope. */
export function registerAskRoute(
  app: FastifyInstance,
  deps: { authenticate: AuthenticationHook; asker: Asker },
): void {
  app.post("/ask", { onRequest: deps.authenticate }, async (request, reply) => {
    const parsed = askBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        message: "The request is invalid",
        // Zod messages come from the schema, never from the input.
        issues: parsed.error.issues.map((issue) => ({ field: issue.path.join(".") || "body", message: issue.message })),
      } satisfies ErrorBody & { issues: { field: string; message: string }[] });
    }
    const { scope } = getAuthContext(request);
    return reply.code(200).send(await deps.asker.ask(scope, parsed.data.question));
  });
}
