import { randomBytes } from "node:crypto";
import { globSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { isShardedProcessTest } from "../run-tests.ts";
import {
  MAX_OBSERVED_WEIGHT_SECONDS,
  MAX_WEIGHT_OVERRIDES_BYTES,
  loadProcessWeights,
} from "./process-weights.ts";

const DURATION_LINE = /\bprocess-file-duration\s+(\S+)\s+(\d+)ms(?:\s|$)/u;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function median(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function medianSeconds(samples: readonly number[]): number {
  return Math.max(0.1, Math.round(median(samples) / 100) / 10);
}

export function parseDurationLines(text: string): Map<string, number[]> {
  const observed = new Map<string, number[]>();
  for (const line of text.split(/\r?\n/u)) {
    const match = DURATION_LINE.exec(line);
    if (match === null) continue;
    const rawPath = match[1];
    const ms = Number(match[2]);
    if (rawPath === undefined || !Number.isFinite(ms) || ms < 0) continue;
    const file = rawPath.replaceAll("\\", "/").replace(/^\.\//u, "");
    const existing = observed.get(file);
    if (existing === undefined) observed.set(file, [ms]);
    else existing.push(ms);
  }
  return observed;
}

export function computeRefreshedWeights(options: {
  observed: ReadonlyMap<string, readonly number[]>;
  snapshot: ReadonlyMap<string, number>;
  existingFiles: ReadonlySet<string>;
}): Record<string, number> {
  const entries = new Map<string, number>();
  for (const [file, weight] of options.snapshot) {
    if (options.existingFiles.has(file) && Number.isFinite(weight) && weight > 0) {
      entries.set(file, weight);
    }
  }
  for (const [file, samples] of options.observed) {
    if (!options.existingFiles.has(file) || samples.length === 0) continue;
    entries.set(file, medianSeconds(samples));
  }
  const sortedKeys = [...entries.keys()].sort(cmp);
  const refreshed: Record<string, number> = {};
  for (const key of sortedKeys) {
    const value = entries.get(key);
    if (value !== undefined) refreshed[key] = value;
  }
  return refreshed;
}

export function computeLandWeightOverrides(
  logs: readonly string[],
  weights: ReadonlyMap<string, number>,
  existingFiles: ReadonlySet<string>,
): Record<string, number> {
  const observed = new Map<string, number[]>();
  for (const log of logs) {
    for (const [file, samples] of parseDurationLines(log)) {
      const duration = median(samples);
      if (duration > MAX_OBSERVED_WEIGHT_SECONDS * 1000 || !existingFiles.has(file)) continue;
      const bucket = observed.get(file) ?? [];
      bucket.push(duration);
      observed.set(file, bucket);
    }
  }
  const overrides = new Map<string, readonly number[]>();
  for (const [file, samples] of observed) {
    const old = weights.get(file);
    const next = medianSeconds(samples);
    const delta = Math.abs(old === undefined ? 0 : next - old);
    if (
      old === undefined ||
      (samples.length >= 2 &&
        delta >= 10 &&
        (Math.max(old, next) >= 2 * Math.min(old, next) ||
          (old < 60 && next >= 60) ||
          (Math.max(old, next) >= 120 && delta >= 20)))
    ) {
      overrides.set(file, samples);
    }
  }
  return computeRefreshedWeights({ observed: overrides, existingFiles, snapshot: new Map() });
}

export function findAbsorbedFragments(options: {
  fragments: ReadonlyMap<string, ReadonlyMap<string, number>>;
  observed: ReadonlyMap<string, readonly number[]>;
  existingFiles: ReadonlySet<string>;
}): string[] {
  return [...options.fragments.entries()]
    .filter(([, entries]) => {
      if (entries.size === 0) return false;
      return [...entries.keys()].every((key) => {
        const samples = options.observed.get(key);
        return (samples !== undefined && samples.length > 0) || !options.existingFiles.has(key);
      });
    })
    .map(([name]) => name)
    .sort(cmp);
}

export function writeFileAtomic(
  targetPath: string,
  content: string,
  writeTemp: (path: string, data: string) => void = (path, data) =>
    writeFileSync(path, data, "utf8"),
): void {
  const tempPath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`,
  );
  try {
    writeTemp(tempPath, content);
    renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      void 0;
    }
    throw error;
  }
}

export function collectExistingTestFiles(engineRoot: string): Set<string> {
  return new Set(
    globSync("**/*.test.ts", { cwd: engineRoot, exclude: ["**/node_modules/**"] }).map((file) =>
      file.replaceAll("\\", "/"),
    ),
  );
}

function runCli(): void {
  const { values } = parseArgs({
    options: {
      log: { type: "string", multiple: true, default: [] },
      write: { type: "boolean", default: false },
      "github-output": { type: "string" },
    },
  });
  const timingDir = import.meta.dirname;
  const engineRoot = resolve(timingDir, "../..");
  const allExistingFiles = collectExistingTestFiles(engineRoot);
  const loaded = loadProcessWeights(timingDir);
  const logs = values.log.map((path) => readFileSync(path, "utf8"));
  if (values["github-output"] !== undefined) {
    const shardedExistingFiles = new Set([...allExistingFiles].filter(isShardedProcessTest));
    const overrides = computeLandWeightOverrides(logs, loaded.weights, shardedExistingFiles);
    const payload = JSON.stringify(overrides);
    if (Buffer.byteLength(payload) > MAX_WEIGHT_OVERRIDES_BYTES) {
      console.warn("warning: land process weights exceed the size limit; using checked-in weights");
      return;
    }
    console.log(`refresh-weights: ${Object.keys(overrides).length} land weight overrides`);
    writeFileSync(values["github-output"], `weights=${payload}\n`, { flag: "a" });
    return;
  }
  const observed = new Map<string, number[]>();
  for (const log of logs) {
    for (const [file, samples] of parseDurationLines(log)) {
      const bucket = observed.get(file);
      if (bucket === undefined) observed.set(file, [...samples]);
      else bucket.push(...samples);
    }
  }
  const refreshed = computeRefreshedWeights({
    observed,
    snapshot: loaded.snapshot,
    existingFiles: allExistingFiles,
  });
  const absorbed = findAbsorbedFragments({
    fragments: loaded.fragments,
    observed,
    existingFiles: allExistingFiles,
  });
  const mode = values.write ? "write" : "dry-run";
  console.log(
    `refresh-weights (${mode}): observed=${observed.size} total=${Object.keys(refreshed).length} absorbed=${absorbed.length}`,
  );
  if (absorbed.length > 0) console.log(`absorbed fragments: ${absorbed.join(", ")}`);
  if (!values.write) return;
  writeFileAtomic(
    join(timingDir, "process-weights.json"),
    `${JSON.stringify(refreshed, null, 2)}\n`,
  );
  for (const name of absorbed) unlinkSync(join(timingDir, "weights.d", name));
}

if (import.meta.main) runCli();
