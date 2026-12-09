/** Dotted numeric versions such as "1.0", "2.2" or "3.1.4". */
export const VERSION_PATTERN = /^\d{1,9}(\.\d{1,9})*$/;

/**
 * Numeric, segment-wise comparison ("1.10" > "1.9"; missing segments count as 0).
 * Returns a negative number, zero or a positive number like Array.sort comparators.
 */
export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const x = left[i] ?? 0;
    const y = right[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
