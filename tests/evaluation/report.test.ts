import { describe, expect, it } from "vitest";
import { buildReport } from "../../evaluation/reports/report.js";

describe("final report", () => {
  const { markdown, json } = buildReport();

  it("has all 15 required sections", () => {
    const titles = [...markdown.matchAll(/^## (\d+)\. /gm)].map((m) => Number(m[1]));
    expect(titles).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
  });

  it("states what was and was not run, and never claims readiness on its own", () => {
    expect(markdown).toMatch(/Assessment readiness/);
    const status = (json as { status: { live: unknown; verdict: { ready: boolean } } }).status;
    if (status.live === "not run") {
      expect(markdown).toMatch(/NOT RUN/);
      expect(markdown).toMatch(/Live answer accuracy: not established/);
      expect(status.verdict.ready).toBe(false);
    }
  });

  it("includes machine-readable status alongside the Markdown", () => {
    expect(json).toHaveProperty("status.offline");
    expect(json).toHaveProperty("summaries");
  });
});
