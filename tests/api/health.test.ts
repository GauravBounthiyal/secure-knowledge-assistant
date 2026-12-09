import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/api/app.js";
import { loadConfig } from "../../src/config/index.js";
import type { Database } from "../../src/database/pool.js";

const config = loadConfig({
  NODE_ENV: "test",
  DATABASE_URL: "postgres://user:secret@localhost:5432/db",
});

function fakeDb(behaviour: "healthy" | "no-pgvector" | "down"): Database {
  return {
    query: async () => {
      if (behaviour === "down") {
        throw new Error("connect ECONNREFUSED postgres://user:secret@db:5432/db");
      }
      return { rows: [{ installed: behaviour === "healthy" }] } as never;
    },
    transaction: async () => {
      throw new Error("not used by the health check");
    },
    close: async () => {},
  };
}

describe("GET /health", () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
  });

  it("returns 200 when the database and pgvector are available", async () => {
    app = buildApp({ config, db: fakeDb("healthy") });
    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: "ok",
      checks: { database: true, pgvector: true },
    });
  });

  it("returns 503 when pgvector is not installed", async () => {
    app = buildApp({ config, db: fakeDb("no-pgvector") });
    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(503);
    expect(response.json().checks).toEqual({ database: true, pgvector: false });
  });

  it("returns 503 without leaking error details when the database is down", async () => {
    app = buildApp({ config, db: fakeDb("down") });
    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      status: "unavailable",
      checks: { database: false, pgvector: false },
    });
    expect(response.body).not.toContain("secret");
    expect(response.body).not.toContain("ECONNREFUSED");
  });

  it("returns 404 for unknown routes", async () => {
    app = buildApp({ config, db: fakeDb("healthy") });
    const response = await app.inject({ method: "GET", url: "/nope" });
    expect(response.statusCode).toBe(404);
  });
});
