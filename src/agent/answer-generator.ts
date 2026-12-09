import { assertAccessScope, type AccessScope } from "../auth/access-scope.js";
import type { Citation } from "../knowledge/evidence.js";
import type { KnowledgeChunk } from "../knowledge/knowledge.service.js";
import type { Logger } from "../shared/logger.js";
import { AgentTimeoutError } from "./errors.js";
import { GRAPH_RECURSION_LIMIT, buildAnswerGraph, type AnswerGraph } from "./graph/build-graph.js";
import type { AgentDeps } from "./graph/deps.js";
import type { RefusalReason } from "./graph/state.js";
import { createNonce } from "./prompts/shared.prompt.js";

export type { RefusalReason } from "./graph/state.js";

/** What an answer generator receives. The scope is the AUTHENTICATED one; the model never sees or sets it. */
export interface AnswerInput {
  scope: AccessScope;
  question: string;
}

/** Facts about the run for operators and tests. Never contains question or document text. */
export interface AnswerTrace {
  rewriteUsed: boolean;
  retrievals: number;
}

export type AnswerOutcome =
  | {
      status: "generated";
      text: string;
      /** Rebuilt from retrieved chunks, never copied from model output. */
      citations: Citation[];
      /** The retrieved passages the answer rests on (the cited ones). */
      evidence: KnowledgeChunk[];
      trace: AnswerTrace;
    }
  | {
      status: "refused";
      /** Internal. Not returned to clients: a refusal must not reveal why. */
      reason: RefusalReason;
      trace: AnswerTrace;
    };

/**
 * The seam between REST and answer generation. `AskService` depends only on this interface.
 * Failures that are NOT refusals (provider outage, timeout, retrieval failure) are thrown, never
 * turned into an answer.
 */
export interface AnswerGenerator {
  generate(input: AnswerInput): Promise<AnswerOutcome>;
}

export interface LangGraphAnswerGeneratorOptions extends Omit<AgentDeps, "createNonce"> {
  /** Deadline for one whole question (all LLM calls and retrievals). */
  timeoutMs: number;
  /** Defaults to a random token per prompt; tests inject a fixed one. */
  createNonce?: AgentDeps["createNonce"];
  logger?: Logger;
}

/** Runs the LangGraph RAG workflow (see graph/build-graph.ts) for one authenticated question. */
export class LangGraphAnswerGenerator implements AnswerGenerator {
  private readonly graph: AnswerGraph;

  constructor(private readonly options: LangGraphAnswerGeneratorOptions) {
    this.graph = buildAnswerGraph({
      llm: options.llm,
      knowledge: options.knowledge,
      policy: options.policy,
      createNonce: options.createNonce ?? createNonce,
    });
  }

  async generate({ scope, question }: AnswerInput): Promise<AnswerOutcome> {
    // First, before any work: no authenticated scope, no agent run.
    assertAccessScope(scope);
    const signal = AbortSignal.timeout(this.options.timeoutMs);

    let final;
    try {
      final = await this.graph.invoke(
        { question, searchQuery: question },
        // The scope travels in the run config, outside the graph state. No checkpointer is used.
        { configurable: { scope }, signal, recursionLimit: GRAPH_RECURSION_LIMIT },
      );
    } catch (error) {
      // Once the deadline has passed, whatever surfaced (an abort, a cancelled call) is a timeout.
      if (signal.aborted) throw new AgentTimeoutError({ cause: error });
      throw error;
    }

    const { outcome } = final;
    if (!outcome) throw new Error("The answer graph finished without an outcome"); // wiring bug: fail closed
    const trace: AnswerTrace = { rewriteUsed: final.rewriteUsed, retrievals: final.retrievalCount };
    this.options.logger?.info(
      { operation: "agent", answerStatus: outcome.status, ...(outcome.status === "refused" ? { refusalReason: outcome.reason } : {}), ...trace },
      "answer agent finished",
    );
    return outcome.status === "generated"
      ? { status: "generated", text: outcome.text, citations: outcome.citations, evidence: outcome.evidence, trace }
      : { status: "refused", reason: outcome.reason, trace };
  }
}
