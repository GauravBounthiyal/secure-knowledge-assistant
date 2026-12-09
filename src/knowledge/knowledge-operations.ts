import { z } from "zod";
import { assertAccessScope, type AccessScope } from "../auth/access-scope.js";
import type { AuditLogger, AuditOperation, AuditOutcome } from "../audit/audit.types.js";
import type { SourceSummary } from "../database/repositories/source.repository.js";
import { toEvidenceItems, type EvidenceItem } from "./evidence.js";
import { MAX_QUERY_CHARS, type KnowledgeSearchResult, type SearchKnowledgeInput } from "./knowledge.service.js";
import type { DocumentSection, SectionRequest } from "./source.service.js";

/** Most passages one search_knowledge call can return. */
export const MAX_SEARCH_LIMIT = 20;
export const DEFAULT_SEARCH_LIMIT = 5;

/** Input rules for search_knowledge; the MCP tool schema is built from these same rules. */
export const searchInputShape = {
  query: z.string().trim().min(1, "query must not be empty").max(MAX_QUERY_CHARS, "query is too long"),
  limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
};
const searchInputSchema = z.object(searchInputShape);
export type SearchInput = z.infer<typeof searchInputSchema>;

export interface SearchOutput {
  query: string;
  resultCount: number;
  results: EvidenceItem[];
}

export interface ListSourcesOutput {
  sources: SourceSummary[];
}

export interface KnowledgeOperationsDeps {
  knowledge: { searchKnowledge(input: SearchKnowledgeInput): Promise<KnowledgeSearchResult> };
  sources: {
    listSources(scope: AccessScope): Promise<SourceSummary[]>;
    getSection(scope: AccessScope, request: SectionRequest): Promise<DocumentSection | null>;
  };
  audit: AuditLogger;
}

/**
 * The operations behind the MCP tools, independent of any transport. Each takes the
 * AuthContext's AccessScope (never a team name) and writes one audit event with the
 * authenticated team, operation, outcome and latency. Nothing about the query, the
 * document or the result is audited.
 */
export class KnowledgeOperations {
  constructor(private readonly deps: KnowledgeOperationsDeps) {}

  /** search_knowledge */
  search(scope: AccessScope, rawInput: SearchInput): Promise<SearchOutput> {
    return this.audited("search_knowledge", scope, async () => {
      const input = searchInputSchema.parse(rawInput);
      const { results } = await this.deps.knowledge.searchKnowledge({
        query: input.query,
        scope,
        limit: input.limit ?? DEFAULT_SEARCH_LIMIT,
      });
      const evidence = toEvidenceItems(results);
      return { value: { query: input.query, resultCount: evidence.length, results: evidence }, outcome: "success" };
    });
  }

  /** get_document_section. Null means "not found" for a missing AND a restricted document alike. */
  getSection(scope: AccessScope, request: SectionRequest): Promise<DocumentSection | null> {
    return this.audited("get_document_section", scope, async () => {
      const section = await this.deps.sources.getSection(scope, request);
      return { value: section, outcome: section === null ? "denied" : "success" };
    });
  }

  /** list_sources */
  listSources(scope: AccessScope): Promise<ListSourcesOutput> {
    return this.audited("list_sources", scope, async () => ({
      value: { sources: await this.deps.sources.listSources(scope) },
      outcome: "success",
    }));
  }

  private async audited<T>(
    operation: AuditOperation,
    scope: AccessScope,
    run: () => Promise<{ value: T; outcome: AuditOutcome }>,
  ): Promise<T> {
    assertAccessScope(scope); // before any work, and before anything is audited under a team
    const started = performance.now();
    try {
      const { value, outcome } = await run();
      await this.deps.audit.record({ operation, outcome, team: scope.team, latencyMs: performance.now() - started });
      return value;
    } catch (error) {
      await this.deps.audit.record({
        operation,
        outcome: "error",
        team: scope.team,
        latencyMs: performance.now() - started,
      });
      throw error;
    }
  }
}
