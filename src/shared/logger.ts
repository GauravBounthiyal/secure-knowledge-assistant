/**
 * Minimal structured logger contract (compatible with Fastify's pino logger).
 * Callers must pass identifiers and counts only, never document or query text.
 */
export interface Logger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export const consoleLogger: Logger = {
  info: (fields, message) => console.log(`[info] ${message} ${JSON.stringify(fields)}`),
  warn: (fields, message) => console.warn(`[warn] ${message} ${JSON.stringify(fields)}`),
  error: (fields, message) => console.error(`[error] ${message} ${JSON.stringify(fields)}`),
};

export const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};
