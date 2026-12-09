import type { Database } from "./pool.js";

export interface DatabaseHealth {
  database: boolean;
  pgvector: boolean;
}

/** Checks connectivity and that the pgvector extension is installed. Never throws. */
export async function checkDatabaseHealth(db: Database): Promise<DatabaseHealth> {
  try {
    const { rows } = await db.query<{ installed: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS installed",
    );
    return { database: true, pgvector: rows[0]?.installed === true };
  } catch {
    return { database: false, pgvector: false };
  }
}
