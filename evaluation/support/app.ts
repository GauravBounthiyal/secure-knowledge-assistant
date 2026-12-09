import type { FastifyInstance } from "fastify";
import { AskService } from "../../src/agent/ask.service.js";
import { LangGraphAnswerGenerator, type AnswerGenerator, type AnswerInput, type AnswerOutcome } from "../../src/agent/answer-generator.js";
import { buildApp } from "../../src/api/app.js";
import type { LlmProvider } from "../../src/llm/llm.types.js";
import type { EvalRuntime } from "./runtime.js";

/** Remembers the internal outcome of the last question (refusal reason, trace). Evaluation diagnostics only. */
export class RecordingGenerator implements AnswerGenerator {
  last: AnswerOutcome | null = null;
  constructor(private readonly inner: AnswerGenerator) {}
  async generate(input: AnswerInput): Promise<AnswerOutcome> {
    this.last = null;
    const outcome = await this.inner.generate(input);
    this.last = outcome;
    return outcome;
  }
}

/** The production agent (same graph, policy and knowledge service) around any LlmProvider. */
export function createGenerator(runtime: EvalRuntime, llm: LlmProvider): LangGraphAnswerGenerator {
  const { config } = runtime;
  return new LangGraphAnswerGenerator({
    llm,
    knowledge: runtime.knowledge,
    policy: {
      minRelevanceScore: config.agent.minRelevanceScore,
      evidenceLimit: config.retrieval.finalResults,
      verifyClaims: config.agent.verifyClaims,
    },
    timeoutMs: config.agent.timeoutMs,
  });
}

export interface EvalApp {
  app: FastifyInstance;
  generator: RecordingGenerator;
}

/** The real REST application (auth hook, /ask, /mcp, error handling) with the given generator. Logging is off. */
export function createAskApp(runtime: EvalRuntime, generator: AnswerGenerator): EvalApp {
  const recording = new RecordingGenerator(generator);
  const app = buildApp({
    config: { ...runtime.config, nodeEnv: "test" },
    db: runtime.db,
    api: {
      authentication: runtime.auth.authentication,
      asker: new AskService({ generator: recording, audit: runtime.auth.audit }),
      operations: runtime.operations,
    },
  });
  return { app, generator: recording };
}
