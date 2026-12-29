import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const WEIGHTS_FRAGMENT_PREFIX = "engine/tooling/test-timing/weights.d/";

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

export function parseWeightFragment(text: string, source: string): Map<string, number> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON in process weight file ${source}: ${String(error)}`);
  }
  if (!isPlainRecord(parsed)) {
    throw new Error(`Process weight file ${source} must contain a JSON object`);
  }
  const result = new Map<string, number>();
  for (const [key, value] of Object.entries(parsed)) {
    if (
      key.trim() === "" ||
      key !== key.trim() ||
      key.startsWith("/") ||
      key.startsWith("./") ||
      key.includes("\\") ||
      key.includes("..")
    ) {
      throw new Error(`Invalid process weight key "${key}" in ${source}`);
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw new Error(`Invalid process weight for "${key}" in ${source}: ${String(value)}`);
    }
    result.set(key, value);
  }
  return result;
}

export type LoadedProcessWeights = {
  weights: Map<string, number>;
  snapshot: Map<string, number>;
  fragments: Map<string, Map<string, number>>;
};

export function loadProcessWeights(timingDir = import.meta.dirname): LoadedProcessWeights {
  const snapshotPath = join(timingDir, "process-weights.json");
  const snapshot = parseWeightFragment(readFileSync(snapshotPath, "utf8"), snapshotPath);
  const weightsDir = join(timingDir, "weights.d");
  let fragmentNames: string[] = [];
  try {
    fragmentNames = readdirSync(weightsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort(cmp);
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
  }
  const fragments = new Map<string, Map<string, number>>();
  const seenKeys = new Map<string, string>();
  const weights = new Map<string, number>(snapshot);
  for (const name of fragmentNames) {
    const filePath = join(weightsDir, name);
    const fragment = parseWeightFragment(
      readFileSync(filePath, "utf8"),
      `${WEIGHTS_FRAGMENT_PREFIX}${name}`,
    );
    for (const [key, value] of fragment) {
      const previous = seenKeys.get(key);
      if (previous !== undefined) {
        throw new Error(`Duplicate process weight key "${key}" in ${previous} and ${name}`);
      }
      seenKeys.set(key, name);
      weights.set(key, value);
    }
    fragments.set(name, fragment);
  }
  return { weights, snapshot, fragments };
}
