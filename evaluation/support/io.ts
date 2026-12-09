import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { RESULTS_DIR } from "../config.js";

/** Writes JSON atomically (temp file + rename) so an interrupted run never leaves a half-written file. */
export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temp, path);
}

export function readJson<T>(path: string): T | null {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null;
}

export const resultPath = (file: string): string => join(RESULTS_DIR, file);

export function saveResult(file: string, value: unknown): string {
  const path = resultPath(file);
  writeJson(path, value);
  return path;
}

export function loadResult<T>(file: string): T | null {
  return readJson<T>(resultPath(file));
}

export const pct = (numerator: number, denominator: number): string =>
  denominator === 0 ? "n/a" : `${((100 * numerator) / denominator).toFixed(1)}%`;

/** "n/d (p%)", the form used throughout the report so numerators and denominators are always visible. */
export const ratio = (numerator: number, denominator: number): string => `${numerator}/${denominator} (${pct(numerator, denominator)})`;
