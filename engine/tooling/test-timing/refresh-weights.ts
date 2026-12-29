import { randomBytes } from "node:crypto";
import { globSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { loadProcessWeights } from "./process-weights.ts";

const DURATION_LINE = /\bprocess-file-duration\s+(\S+)\s+(\d+)ms(?:\s|$)/u;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isProcessGroupFile(file: string): boolean {
  return file.endsWith(".process.test.ts") || file.endsWith(".perf.test.ts");
}

function medianSeconds(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianMs =
    sorted.length % 2 === 1
      ? (sorted[mid] ?? 0)
      : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  return Math.max(0.1, Math.round(medianMs / 100) / 10);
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

function runCli(): void {
  const { values } = parseArgs({
    options: {
      log: { type: "string", multiple: true, default: [] },
      write: { type: "boolean", default: false },
    },
  });
  const timingDir = import.meta.dirname;
  const engineRoot = resolve(timingDir, "../..");
  const existingFiles = new Set(
    globSync("**/*.test.ts", { cwd: engineRoot, exclude: ["**/node_modules/**"] }).filter(
      isProcessGroupFile,
    ),
  );
  const observed = new Map<string, number[]>();
  for (const logPath of values.log) {
    for (const [file, samples] of parseDurationLines(readFileSync(logPath, "utf8"))) {
      const bucket = observed.get(file);
      if (bucket === undefined) observed.set(file, [...samples]);
      else bucket.push(...samples);
    }
  }
  const loaded = loadProcessWeights(timingDir);
  const refreshed = computeRefreshedWeights({
    observed,
    snapshot: loaded.snapshot,
    existingFiles,
  });
  const absorbed = findAbsorbedFragments({
    fragments: loaded.fragments,
    observed,
    existingFiles,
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
