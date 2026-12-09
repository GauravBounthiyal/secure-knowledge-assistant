import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Integration test files share one PostgreSQL database (some commit rows), so files run
    // one at a time. Tests inside a file are already sequential.
    fileParallelism: false,
  },
});
