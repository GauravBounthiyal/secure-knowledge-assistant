import { describe, expect, it } from "vitest";
import { assertAccessScope, canRead, createAccessScope, type AccessScope } from "../../src/auth/access-scope.js";
import type { Database } from "../../src/database/pool.js";
import { reciprocalRankFusion } from "../../src/knowledge/retrieval/hybrid-search.js";
import { extractSearchTerms, keywordSearch } from "../../src/knowledge/retrieval/keyword-search.js";
import type { RankedChunk } from "../../src/knowledge/retrieval/retrieval.types.js";
import { vectorSearch } from "../../src/knowledge/retrieval/vector-search.js";
import { RetrievalService } from "../../src/knowledge/retrieval/retrieval.service.js";
import type { Team } from "../../src/shared/teams.js";
import { topicVector } from "../helpers/embeddings.js";

const chunk = (id: string, score = 1, team: Team = "all"): RankedChunk => ({
  chunkId: id,
  documentId: `doc-${id}`,
  docId: `doc-${id}`,
  title: `Title ${id}`,
  team,
  version: "1.0",
  date: "2026-01-01",
  chunkIndex: 0,
  sectionTitle: `Section ${id}`,
  sectionPath: `Section ${id}`,
  content: `content ${id}`,
  metadata: {},
  score,
});

const options = { rrfK: 60, mergedCandidates: 30 };

describe("reciprocalRankFusion", () => {
  it("scores each list as 1/(k + rank) and sums across lists", () => {
    const merged = reciprocalRankFusion([chunk("a"), chunk("b")], [chunk("b"), chunk("c")], options);
    const byId = Object.fromEntries(merged.map((m) => [m.chunk.chunkId, m]));
    expect(byId["a"]?.fusedScore).toBeCloseTo(1 / 61);
    expect(byId["b"]?.fusedScore).toBeCloseTo(1 / 62 + 1 / 61);
    expect(byId["c"]?.fusedScore).toBeCloseTo(1 / 62);
  });

  it("removes duplicates: a chunk found by both searches appears once, ranked first", () => {
    const merged = reciprocalRankFusion([chunk("a"), chunk("b")], [chunk("b"), chunk("c")], options);
    expect(merged.map((m) => m.chunk.chunkId)).toEqual(["b", "a", "c"]);
    expect(new Set(merged.map((m) => m.chunk.chunkId)).size).toBe(merged.length);
  });

  it("keeps the provenance of each candidate (ranks and raw scores per method)", () => {
    const [top] = reciprocalRankFusion([chunk("a", 0.9), chunk("b", 0.8)], [chunk("b", 4.2)], options);
    expect(top).toMatchObject({
      vectorRank: 2,
      vectorScore: 0.8,
      keywordRank: 1,
      keywordScore: 4.2,
    });
    expect(top?.chunk).not.toHaveProperty("score");
    const only = reciprocalRankFusion([chunk("x")], [], options)[0];
    expect(only).toMatchObject({ vectorRank: 1, keywordRank: null, keywordScore: null });
  });

  it("caps the merged list at mergedCandidates, keeping the strongest", () => {
    const vector = Array.from({ length: 20 }, (_, i) => chunk(`v${i}`));
    const keyword = Array.from({ length: 20 }, (_, i) => chunk(`k${i}`));
    const merged = reciprocalRankFusion(vector, keyword, { rrfK: 60, mergedCandidates: 30 });
    expect(merged).toHaveLength(30);
    expect(merged.slice(0, 2).map((m) => m.chunk.chunkId)).toEqual(["k0", "v0"].sort());
    expect(merged.some((m) => m.chunk.chunkId === "v19" && m.keywordRank === null)).toBe(false);
  });

  it("is deterministic, including for ties", () => {
    const run = () => reciprocalRankFusion([chunk("b"), chunk("a")], [chunk("a"), chunk("b")], options).map((m) => m.chunk.chunkId);
    expect(run()).toEqual(run());
  });

  it("handles empty inputs", () => {
    expect(reciprocalRankFusion([], [], options)).toEqual([]);
  });
});

describe("extractSearchTerms", () => {
  it("keeps numbers, section identifiers and times whole", () => {
    expect(extractSearchTerms("What does section 19.3 say about 9:30 and 24 days?")).toEqual(
      expect.arrayContaining(["19.3", "9:30", "24", "section"]),
    );
  });

  it("lower-cases, de-duplicates and caps the number of terms", () => {
    expect(extractSearchTerms("Leave LEAVE leave")).toEqual(["leave"]);
    expect(extractSearchTerms(Array.from({ length: 100 }, (_, i) => `term${i}`).join(" "))).toHaveLength(32);
  });

  it("drops SQL/tsquery punctuation so the input cannot alter the query structure", () => {
    const terms = extractSearchTerms(`'; DROP TABLE documents; -- & | ! ( ) :*`);
    expect(terms).toEqual(["drop", "table", "documents"]);
    for (const term of terms) expect(term).toMatch(/^[\p{L}\p{N}]+(?:[.:/,'-][\p{L}\p{N}]+)*$/u);
  });

  it("returns nothing for punctuation-only input", () => {
    expect(extractSearchTerms("?!... --")).toEqual([]);
  });
});

describe("access scope", () => {
  it("maps each team to exactly the teams it may read", () => {
    expect(createAccessScope("hr").allowedTeams).toEqual(["hr", "all"]);
    expect(createAccessScope("finance").allowedTeams).toEqual(["finance", "all"]);
    expect(createAccessScope("all").allowedTeams).toEqual(["all"]);
  });

  it("evaluates canRead against the document team", () => {
    const hr = createAccessScope("hr");
    expect(canRead(hr, "hr")).toBe(true);
    expect(canRead(hr, "all")).toBe(true);
    expect(canRead(hr, "finance")).toBe(false);
    expect(canRead(createAccessScope("all"), "hr")).toBe(false);
  });

  it("fails closed for an unknown or malicious team", () => {
    for (const team of ["admin", "HR", "hr,finance", "", "*", "hr' OR '1'='1"]) {
      expect(() => createAccessScope(team as Team), team).toThrow(/unknown team/);
    }
  });

  it("is immutable", () => {
    const scope = createAccessScope("hr");
    expect(() => {
      (scope.allowedTeams as Team[]).push("finance");
    }).toThrow();
    expect(scope.allowedTeams).toEqual(["hr", "all"]);
  });

  it("rejects a hand-built scope, so a search cannot be run unrestricted", async () => {
    const forged = { team: "hr", allowedTeams: ["hr", "finance", "all"] } as unknown as AccessScope;
    expect(() => assertAccessScope(forged)).toThrow(/access scope issued by authentication/);

    const throwingDb = {
      query: async () => {
        throw new Error("the database must not be reached");
      },
      transaction: async () => {
        throw new Error("the database must not be reached");
      },
      close: async () => {},
    } as Database;
    await expect(vectorSearch(throwingDb, forged, topicVector(1), 5)).rejects.toThrow(/access scope issued by authentication/);
    await expect(keywordSearch(throwingDb, forged, "leave", 5)).rejects.toThrow(/access scope issued by authentication/);
  });
});

describe("RetrievalService", () => {
  it("refuses a missing or forged scope before touching the database", async () => {
    const db = {
      query: async () => {
        throw new Error("the database must not be reached");
      },
      transaction: async () => {
        throw new Error("the database must not be reached");
      },
      close: async () => {},
    } as Database;
    const service = new RetrievalService(db, {
      vectorCandidates: 20,
      keywordCandidates: 20,
      mergedCandidates: 30,
      rrfK: 60,
    });
    const forged = { team: "hr", allowedTeams: ["hr", "finance", "all"] } as unknown as AccessScope;
    for (const scope of [forged, undefined, "hr"]) {
      await expect(
        service.retrieve({ scope: scope as never, query: "salary", queryEmbedding: topicVector(1) }),
      ).rejects.toThrow(/access scope issued by authentication/);
    }
  });
});
