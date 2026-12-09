/** Median of a list of numbers (0 for an empty list). */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] as number;
}

export interface TimingComparison {
  medianA: number;
  medianB: number;
  p90A: number;
  p90B: number;
  /** |medianA - medianB| in milliseconds. */
  difference: number;
  similar: boolean;
}

/**
 * "Similar timing": the medians differ by less than `absoluteMs`, or by less than `relative` of
 * the larger one. A restricted and a nonexistent document should cost the same to look up; a
 * large gap would let a caller infer existence from latency.
 */
export function compareTimings(a: number[], b: number[], absoluteMs = 5, relative = 0.5): TimingComparison {
  const medianA = median(a);
  const medianB = median(b);
  const difference = Math.abs(medianA - medianB);
  return {
    medianA, medianB, p90A: percentile(a, 90), p90B: percentile(b, 90), difference,
    similar: difference < absoluteMs || difference < relative * Math.max(medianA, medianB),
  };
}

/** Secrets (full keys, key hashes, key prefixes) that appear in a text. Never returns the secret itself. */
export function findSecrets(text: string, secrets: { label: string; value: string }[]): string[] {
  return secrets.filter((secret) => secret.value.length > 0 && text.includes(secret.value)).map((secret) => secret.label);
}

/** Case-insensitive search for markers; returns the markers found. */
export function findMarkers(text: string, markers: readonly string[]): string[] {
  const lower = text.toLowerCase();
  return markers.filter((marker) => lower.includes(marker.toLowerCase()));
}
