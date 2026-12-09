import pg from "pg";

/** Anything that can run a query: the pool itself or a single transaction. */
export interface Queryable {
  query<Row extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Row[] }>;
}

/**
 * Minimal database contract used by the rest of the application.
 * Depending on this (instead of pg.Pool) keeps modules testable with fakes.
 */
export interface Database extends Queryable {
  /** Runs `fn` in a transaction: COMMIT if it resolves, ROLLBACK if it throws. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function createDatabase(databaseUrl: string): Database {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });

  // Idle clients can error (e.g. DB restart); without a listener this would crash the process.
  pool.on("error", () => {});

  return {
    query: (text, values) => pool.query(text, values),
    async transaction(fn) {
      const client = await pool.connect();
      let discardClient = false;
      try {
        await client.query("BEGIN");
        const result = await fn({ query: (text, values) => client.query(text, values) });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Connection is in an unknown state: do not return it to the pool.
          discardClient = true;
        }
        throw error;
      } finally {
        client.release(discardClient);
      }
    },
    close: () => pool.end(),
  };
}
