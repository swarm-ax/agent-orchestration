import { execFileSync } from "node:child_process";
import { appendFileSync, globSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { parseArgs } from "node:util";

import { extractRelativeImports } from "./engine-source-hash.ts";
import {
  DEFAULT_PROCESS_WEIGHT,
  EXCLUSIVE_TESTS,
  NATIVE_TESTS,
  processWeights,
} from "./run-tests.ts";

export const MAX_PROCESS_SHARDS = 4;
export const TARGET_SHARD_WEIGHT = 1400;
export const MUST_ANSWER_TEST = "src/slice-router/must-answer.process.test.ts";

const SOURCE_EXT = /\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/u;
const TEST_FILE = /\.test\.[^/]+$/u;

const GLOBAL_INPUT_FILES = new Set(
  (
    "engine/package.json engine/pnpm-lock.yaml pnpm-lock.yaml engine/pnpm-workspace.yaml " +
    "pnpm-workspace.yaml engine/tsconfig.json tsconfig.json .nvmrc .github/workflows/typescript.yml " +
    "engine/src/cli.ts engine/src/native.ts engine/src/slice-router/router.ts " +
    "engine/src/slice-router/wire.ts engine/src/slice-router/wire-native.ts " +
    "engine/src/slice-router/resolve.ts engine/src/slice-router/stages.ts " +
    "engine/tooling/run-tests.ts engine/tooling/select-process-tests.ts " +
    "skills/agent-orchestration/assets/assets.example.yaml skills/agent-orchestration/catalog.yaml"
  ).split(" "),
);

const IGNORED_FILES = new Set(
  (
    "README.md AGENTS.md CODING_STANDARDS.md LICENSE .gitignore ruff.toml skills-lock.json " +
    "engine/README.md engine/.oxfmtrc.json engine/.oxlintrc.json engine/knip.json " +
    ".github/pull_request_template.md .github/CODEOWNERS"
  ).split(" "),
);

const IGNORED_PREFIXES = (
  "docs/ changes/ .agents/ .claude-plugin/ .github/ISSUE_TEMPLATE/ " +
  ".swarmready/ tools/added-comments/ skills/agent-orchestration/engine-changes/"
).split(" ");

export type ProcessSelectionOptions = {
  event: string;
  base?: string | undefined;
  changedPaths?: readonly string[] | undefined;
  allFiles?: readonly string[] | undefined;
  readSource?: ((engineRelPath: string) => string) | undefined;
  weights?: ReadonlyMap<string, number> | undefined;
  repoRoot?: string | undefined;
};

export type ProcessSelectionResult = {
  full: boolean;
  reason: string;
  files: readonly string[];
  shards: readonly string[];
  shardCount: number;
  totalWeight: number;
};

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function normalizeRepoPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//u, "");
}

export function isGlobalInput(repoPath: string): boolean {
  const path = normalizeRepoPath(repoPath);
  if (GLOBAL_INPUT_FILES.has(path)) return true;
  if (path.startsWith("engine/src/core/")) return true;
  if (path.startsWith("skills/agent-orchestration/scripts/") && path.endsWith(".py")) return true;
  if (path.startsWith("tests/fixtures/")) return true;
  return false;
}

export function isIgnoredPath(repoPath: string): boolean {
  const path = normalizeRepoPath(repoPath);
  return IGNORED_FILES.has(path) || IGNORED_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function isTestFile(engineRelPath: string): boolean {
  return TEST_FILE.test(engineRelPath);
}

function isEngineScopedPath(repoPath: string): boolean {
  if (!repoPath.startsWith("engine/src/") && !repoPath.startsWith("engine/tooling/")) return false;
  return !repoPath.split("/").includes("..");
}

export function buildReverseImportGraph(
  allFiles: readonly string[],
  readSource: (engineRelPath: string) => string,
): Map<string, Set<string>> {
  const fileSet = new Set(allFiles);
  const reverse = new Map<string, Set<string>>();
  const addEdge = (target: string, importer: string) => {
    let importers = reverse.get(target);
    if (importers === undefined) {
      importers = new Set();
      reverse.set(target, importers);
    }
    importers.add(importer);
  };
  for (const file of allFiles) {
    if (!SOURCE_EXT.test(file)) continue;
    for (const spec of extractRelativeImports(readSource(file), file)) {
      const target = posix.normalize(posix.join(posix.dirname(file), spec));
      addEdge(target, file);
      if (target.endsWith(".js") && !fileSet.has(target)) {
        const tsTarget = target.slice(0, -3) + ".ts";
        if (fileSet.has(tsTarget)) addEdge(tsTarget, file);
      }
    }
  }
  return reverse;
}

export function subtreeTests(engineRelPath: string, candidates: readonly string[]): string[] {
  if (isTestFile(engineRelPath)) return [];
  const parts = engineRelPath.split("/");
  if (parts[0] === "src" && parts[1] === "commands") {
    const prefix = parts.length >= 4 ? `src/commands/${parts[2]}/` : "src/commands/";
    return candidates.filter((file) => file.startsWith(prefix));
  }
  if (parts[0] === "src") {
    if (parts.length >= 3) {
      const prefix = `src/${parts[1]}/`;
      return candidates.filter((file) => file.startsWith(prefix));
    }
    return candidates.filter((file) => file.startsWith("src/") && !file.slice(4).includes("/"));
  }
  if (parts[0] === "tooling") {
    if (parts.length >= 3) {
      const prefix = `tooling/${parts[1]}/`;
      return candidates.filter((file) => file.startsWith(prefix));
    }
    return candidates.filter((file) => file.startsWith("tooling/") && !file.slice(8).includes("/"));
  }
  return [];
}

export function computeShardPlan(
  files: readonly string[],
  full: boolean,
  weights: ReadonlyMap<string, number> = processWeights,
): { shards: string[]; shardCount: number; totalWeight: number } {
  if (files.length === 0) return { shards: [], shardCount: 0, totalWeight: 0 };
  const rawWeight = files.reduce(
    (sum, file) => sum + (weights.get(file) ?? DEFAULT_PROCESS_WEIGHT),
    0,
  );
  const totalWeight = Math.round(rawWeight * 10) / 10;
  const desired = full
    ? MAX_PROCESS_SHARDS
    : Math.max(1, Math.ceil(rawWeight / TARGET_SHARD_WEIGHT));
  const shardCount = Math.min(MAX_PROCESS_SHARDS, files.length, desired);
  const shards = Array.from({ length: shardCount }, (_, index) => `${index + 1}/${shardCount}`);
  return { shards, shardCount, totalWeight };
}

function gitChangedPaths(repoRoot: string, base: string): string[] {
  if (base === "" || base.startsWith("-")) throw new Error(`invalid diff base: ${base}`);
  const raw = execFileSync(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return raw.split("\0").filter((entry) => entry !== "");
}

function discoverEngineFiles(engineRoot: string): string[] {
  return globSync("**/*", { cwd: engineRoot, exclude: ["**/node_modules/**"] })
    .filter((file) => SOURCE_EXT.test(file) || file.endsWith(".json"))
    .sort(cmp);
}

function candidateProcessTests(allFiles: readonly string[]): string[] {
  return allFiles
    .filter(
      (file) =>
        file.endsWith(".process.test.ts") && !EXCLUSIVE_TESTS.has(file) && !NATIVE_TESTS.has(file),
    )
    .sort(cmp);
}

function buildResult(
  files: readonly string[],
  full: boolean,
  reason: string,
  weights: ReadonlyMap<string, number>,
): ProcessSelectionResult {
  const plan = computeShardPlan(files, full, weights);
  return { full, reason, files, ...plan };
}

function resolveChangedPaths(
  options: ProcessSelectionOptions,
  repoRoot: string,
): { ok: true; paths: readonly string[] } | { ok: false; reason: string } {
  if (options.changedPaths !== undefined) return { ok: true, paths: options.changedPaths };
  const base = options.base?.trim() ?? "";
  if (base === "") return { ok: false, reason: "missing CANDIDATE_BASE" };
  try {
    return { ok: true, paths: gitChangedPaths(repoRoot, base) };
  } catch (error) {
    return { ok: false, reason: `git diff failed: ${String(error)}` };
  }
}

function classifyChangedPaths(
  rawChanged: readonly string[],
): { ok: true; engineChanged: string[] } | { ok: false; reason: string } {
  const engineChanged: string[] = [];
  for (const entry of rawChanged) {
    const path = normalizeRepoPath(entry);
    if (path === "") continue;
    if (isGlobalInput(path)) return { ok: false, reason: `global input: ${path}` };
    if (isIgnoredPath(path)) continue;
    if (isEngineScopedPath(path)) {
      engineChanged.push(path.slice("engine/".length));
      continue;
    }
    return { ok: false, reason: `unknown path: ${path}` };
  }
  return { ok: true, engineChanged };
}

function collectSelectedTests(
  engineChanged: readonly string[],
  candidates: readonly string[],
  reverse: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const candidateSet = new Set(candidates);
  const selected = new Set<string>();
  const visited = new Set<string>(engineChanged);
  const queue = [...engineChanged];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined) continue;
    if (candidateSet.has(current)) selected.add(current);
    for (const importer of reverse.get(current) ?? []) {
      if (!visited.has(importer)) {
        visited.add(importer);
        queue.push(importer);
      }
    }
  }
  for (const rel of engineChanged) {
    for (const file of subtreeTests(rel, candidates)) selected.add(file);
    const touchesCommandsOrRouter =
      rel.startsWith("src/commands") || rel.startsWith("src/slice-router/");
    if (!isTestFile(rel) && touchesCommandsOrRouter && candidateSet.has(MUST_ANSWER_TEST)) {
      selected.add(MUST_ANSWER_TEST);
    }
  }
  return [...selected].sort(cmp);
}

export function selectProcessTests(options: ProcessSelectionOptions): ProcessSelectionResult {
  const repoRoot = options.repoRoot ?? resolve(import.meta.dirname, "../..");
  const engineRoot = join(repoRoot, "engine");
  const weights = options.weights ?? processWeights;
  const allFiles = options.allFiles ?? discoverEngineFiles(engineRoot);
  const candidates = candidateProcessTests(allFiles);
  const failClosed = (reason: string) => buildResult(candidates, true, reason, weights);

  if (options.event !== "pull_request") {
    return failClosed(`event=${options.event === "" ? "unknown" : options.event}`);
  }
  const diff = resolveChangedPaths(options, repoRoot);
  if (!diff.ok) return failClosed(diff.reason);
  const classified = classifyChangedPaths(diff.paths);
  if (!classified.ok) return failClosed(classified.reason);
  if (classified.engineChanged.length === 0) {
    return buildResult([], false, "no engine paths changed", weights);
  }

  const readSource =
    options.readSource ??
    ((engineRelPath: string) => readFileSync(join(engineRoot, engineRelPath), "utf8"));
  let reverse: Map<string, Set<string>>;
  try {
    reverse = buildReverseImportGraph(allFiles, readSource);
  } catch (error) {
    return failClosed(`import graph failed: ${String(error)}`);
  }

  const files = collectSelectedTests(classified.engineChanged, candidates, reverse);
  const full = candidates.length > 0 && files.length === candidates.length;
  return buildResult(
    files,
    full,
    full ? "selection covered all process tests" : "selective",
    weights,
  );
}

function runCli(): void {
  const { values } = parseArgs({
    options: {
      event: { type: "string", default: "" },
      base: { type: "string", default: "" },
      "github-output": { type: "string" },
      "write-files": { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  let result: ProcessSelectionResult;
  try {
    result = selectProcessTests({ event: values.event, base: values.base });
  } catch (error) {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const candidates = candidateProcessTests(discoverEngineFiles(join(repoRoot, "engine")));
    result = buildResult(candidates, true, `selector error: ${String(error)}`, processWeights);
  }
  if (
    values.event === "pull_request" &&
    result.full &&
    (result.reason.startsWith("missing ") ||
      result.reason.startsWith("git diff failed") ||
      result.reason.startsWith("import graph failed") ||
      result.reason.startsWith("selector error"))
  ) {
    console.warn(
      `::warning::Process test selection failed closed (${result.reason}); running all shards.`,
    );
  }
  if (values["github-output"] !== undefined && values["github-output"] !== "") {
    const lines = [
      `shards=${JSON.stringify(result.shards)}`,
      `shard_count=${result.shardCount}`,
      `full=${result.full ? "true" : "false"}`,
    ];
    appendFileSync(values["github-output"], `${lines.join("\n")}\n`, "utf8");
  }
  if (values["write-files"] !== undefined && values["write-files"] !== "") {
    const body = result.files.length > 0 ? `${result.files.join("\n")}\n` : "";
    writeFileSync(values["write-files"], body, "utf8");
  }
  if (values.json) {
    console.log(JSON.stringify(result));
  } else {
    console.log(
      `process-selection: full=${result.full} files=${result.files.length} weight=${result.totalWeight}s shards=${JSON.stringify(result.shards)} reason=${result.reason}`,
    );
  }
}

if (import.meta.main) runCli();
