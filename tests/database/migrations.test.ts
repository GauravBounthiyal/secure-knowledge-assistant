import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EMBEDDING_DIMENSIONS } from "../../src/config/index.js";

// Static checks that run without a database.
const migrationsDir = join(import.meta.dirname, "../../src/database/migrations");
const files = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort();
const sql = (name: string): string => readFileSync(join(migrationsDir, name), "utf8");
const allSql = files.map(sql).join("\n");

describe("migration files", () => {
  it("are sequentially numbered", () => {
    expect(files.map((name) => name.slice(0, 3))).toEqual(["001", "002", "003", "004", "005", "006", "007", "008", "009"]);
  });

  it("each declare Up and Down sections", () => {
    for (const name of files) {
      expect(sql(name), name).toContain("-- Up Migration");
      expect(sql(name), name).toContain("-- Down Migration");
    }
  });

  it("create every required table", () => {
    for (const table of ["api_keys", "documents", "document_chunks", "audit_logs"]) {
      expect(allSql).toMatch(new RegExp(`CREATE TABLE ${table} \\(`));
    }
  });

  it("enable the pgvector extension before use", () => {
    expect(files[0]).toMatch(/pgvector/);
    expect(allSql).toContain("CREATE EXTENSION IF NOT EXISTS vector");
  });

  it("keep the embedding column dimension in sync with the application config", () => {
    expect(allSql).toContain(`vector(${EMBEDDING_DIMENSIONS})`);
  });

  it("allow chunks to exist before embeddings (nullable embedding, no placeholder vectors)", () => {
    expect(sql("006_ingestion_support.sql")).toContain(
      "ALTER TABLE document_chunks ALTER COLUMN embedding DROP NOT NULL",
    );
  });

  it("define key integrity constraints", () => {
    expect(allSql).toContain("UNIQUE (key_hash)");
    expect(allSql).toContain("UNIQUE (doc_id, version)");
    expect(allSql).toContain("REFERENCES documents (id) ON DELETE CASCADE");
    expect(allSql).toContain("WHERE is_current");
  });
});
