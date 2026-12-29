import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const WEIGHTS_FRAGMENT_PREFIX = "engine/tooling/test-timing/weights.d/";

export const MAX_WEIGHT_OVERRIDES_BYTES = 64 * 1024;
export const MAX_OBSERVED_WEIGHT_SECONDS = 600;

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

function skipJsonString(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') return i + 1;
    i += 1;
  }
  return text.length;
}

function assertNoDuplicateTopLevelKeys(text: string, source: string): void {
  const seen = new Set<string>();
  let depth = 0;
  let expectKey = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const end = skipJsonString(text, i);
      if (depth === 1 && expectKey) {
        const key = JSON.parse(text.slice(i, end)) as string;
        if (seen.has(key)) {
          throw new Error(`Duplicate process weight key "${key}" in ${source}`);
        }
        seen.add(key);
        expectKey = false;
      }
      i = end;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
      if (depth === 1) expectKey = true;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) break;
    } else if (depth === 1 && ch === ",") {
      expectKey = true;
    }
    i += 1;
  }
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
  assertNoDuplicateTopLevelKeys(text, source);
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

export function readObservedProcessWeights(
  source = process.env["AO_PROCESS_WEIGHT_OVERRIDES"],
): ReadonlyMap<string, number> {
  if (source === undefined || source === "") return new Map();
  try {
    if (Buffer.byteLength(source) <= MAX_WEIGHT_OVERRIDES_BYTES) {
      const weights = parseWeightFragment(source, "green land runs");
      if ([...weights.values()].every((seconds) => seconds <= MAX_OBSERVED_WEIGHT_SECONDS)) {
        return weights;
      }
    }
  } catch {
    // Optional CI timing evidence can always fall back to the checked-in data.
  }
  console.warn("warning: invalid land process weights; using checked-in weights");
  return new Map();
}

export type LoadProcessWeightsOptions = {
  observed?: string | undefined;
  isAllowedKey?: ((key: string) => boolean) | undefined;
};

export type LoadedProcessWeights = {
  weights: Map<string, number>;
  snapshot: Map<string, number>;
  fragments: Map<string, Map<string, number>>;
};

export function loadProcessWeights(
  timingDir = import.meta.dirname,
  options?: LoadProcessWeightsOptions,
): LoadedProcessWeights {
  const snapshotPath = join(timingDir, "process-weights.json");
  const snapshot = parseWeightFragment(readFileSync(snapshotPath, "utf8"), snapshotPath);
  const weightsDir = join(timingDir, "weights.d");
  let entries: string[] = [];
  try {
    entries = readdirSync(weightsDir).sort(cmp);
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
  }
  const fragments = new Map<string, Map<string, number>>();
  const seenKeys = new Map<string, string>();
  const weights = new Map<string, number>(snapshot);
  for (const name of entries) {
    const filePath = join(weightsDir, name);
    const stat = lstatSync(filePath);
    if (!stat.isFile() || !name.endsWith(".json")) {
      throw new Error(
        `Invalid entry "${name}" in ${WEIGHTS_FRAGMENT_PREFIX}: only regular .json files are allowed`,
      );
    }
    const source = `${WEIGHTS_FRAGMENT_PREFIX}${name}`;
    const fragment = parseWeightFragment(readFileSync(filePath, "utf8"), source);
    for (const [key, value] of fragment) {
      if (options?.isAllowedKey?.(key) === false) {
        throw new Error(`Disallowed process weight key "${key}" in ${source}`);
      }
      const previous = seenKeys.get(key);
      if (previous !== undefined) {
        throw new Error(`Duplicate process weight key "${key}" in ${previous} and ${name}`);
      }
      seenKeys.set(key, name);
      weights.set(key, value);
    }
    fragments.set(name, fragment);
  }
  if (options?.observed !== undefined) {
    for (const [file, weight] of readObservedProcessWeights(options.observed)) {
      if (options.isAllowedKey?.(file) !== false) weights.set(file, weight);
    }
  }
  return { weights, snapshot, fragments };
}
