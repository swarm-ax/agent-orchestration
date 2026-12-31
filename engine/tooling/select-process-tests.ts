import { execFileSync } from "node:child_process";
import { appendFileSync, globSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { parseArgs } from "node:util";

import { extractRelativeImports } from "./engine-source-hash.ts";
import { DEFAULT_PROCESS_WEIGHT, isShardedProcessTest, processWeights } from "./run-tests.ts";
import { MAX_QUEUE_SHARDS, MIN_QUEUE_SHARDS, readQueueShardBudget } from "./runner-pool-budget.ts";
import { extractPathLiteralSpecs } from "./select-process-paths.ts";
import {
  WEIGHTS_FRAGMENT_PREFIX,
  loadProcessWeights,
  parseWeightFragment,
} from "./test-timing/process-weights.ts";

const TARGET_QUEUE = 1350;
const CAPACITY_WARNING_SHARDS = 8;

export const MAX_PROCESS_SHARDS = 8;
export const TARGET_SHARD_WEIGHT = 1400;
export const MAX_SHARD_WEIGHT_BUDGET = 2000;
export const MUST_ANSWER_TEST = "src/slice-router/must-answer.process.test.ts";

const SOURCE_EXT = /\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/u;
const TEST_FILE = /\.test\.[^/]+$/u;

const GLOBAL_INPUT_FILES = new Set(
  (
    "engine/package.json engine/pnpm-lock.yaml pnpm-lock.yaml engine/pnpm-workspace.yaml " +
    "pnpm-workspace.yaml engine/tsconfig.json tsconfig.json engine/.oxlintrc.json .nvmrc " +
    ".agents/orchestration.md .github/workflows/typescript.yml engine/src/cli.ts engine/src/native.ts " +
    "engine/src/slice-router/router.ts engine/src/slice-router/wire.ts " +
    "engine/src/slice-router/wire-native.ts engine/src/slice-router/resolve.ts " +
    "engine/src/slice-router/stages.ts engine/tooling/run-tests.ts " +
    "engine/tooling/select-process-paths.ts engine/tooling/select-process-tests.ts " +
    "engine/tooling/in-process-bundle-entry.ts engine/tooling/in-process-cli.ts engine/tooling/in-process-eligibility.ts " +
    "engine/tooling/in-process-isolation.ts engine/tooling/test-cli-bundle.ts engine/tooling/test-cli-entry.ts " +
    "skills/agent-orchestration/assets/assets.example.yaml skills/agent-orchestration/catalog.yaml"
  ).split(" "),
);

const TEST_RUNNER = "tooling/run-tests.ts";
const TEST_CLI_ENTRY_FILE = "tooling/test-cli-entry.ts";
const UNBUNDLED_SMOKE_TEST = "tooling/tests/unbundled-cli-smoke.process.test.ts";
const BUILD_ENTRIES = ["tooling/native-build.ts", "tooling/build-node-bundle.ts"];
const BUILD_LIST_TEST = "tooling/engine-source-hash-selection.process.test.ts";
const SELECTOR_TEST = "tooling/select-process-tests.process.test.ts";

const KNIP_FRAGMENT_PREFIX = "engine/knip.d/";
const KNIP_LOADER = "tooling/knip-config.ts";

const IGNORED_FILES = new Set(
  (
    "README.md AGENTS.md CODING_STANDARDS.md LICENSE .gitignore ruff.toml skills-lock.json " +
    "engine/README.md engine/.oxfmtrc.json engine/knip.json engine/knip.config.ts " +
    ".github/pull_request_template.md .github/CODEOWNERS .github/runner-pool.json engine/knip.d/README.md"
  ).split(" "),
);

const IGNORED_PREFIXES = (
  "docs/ changes/ .agents/ .claude-plugin/ .github/ISSUE_TEMPLATE/ " +
  "tools/added-comments/ skills/agent-orchestration/engine-changes/ .swarmready/config-ratchet/"
).split(" ");

export type ProcessSelectionOptions = {
  event: string;
  queue?: { maxShards: number; weightsUnknown?: boolean } | undefined;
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
  budgetAdvisory?: string | undefined;
};

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const normalizeRepoPath = (path: string): string =>
  path.replaceAll("\\", "/").replace(/^\.\//u, "");

export function isGlobalInput(repoPath: string): boolean {
  const path = normalizeRepoPath(repoPath);
  return (
    GLOBAL_INPUT_FILES.has(path) ||
    path.startsWith("engine/src/core/") ||
    (path.startsWith("skills/agent-orchestration/scripts/") && path.endsWith(".py")) ||
    path.startsWith("tests/fixtures/")
  );
}

export function isIgnoredPath(repoPath: string): boolean {
  const path = normalizeRepoPath(repoPath);
  return IGNORED_FILES.has(path) || IGNORED_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function isTestFile(engineRelPath: string): boolean {
  return TEST_FILE.test(engineRelPath);
}

function isEngineScopedPath(repoPath: string): boolean {
  return (
    (repoPath.startsWith("engine/src/") || repoPath.startsWith("engine/tooling/")) &&
    !repoPath.split("/").includes("..")
  );
}

export function isNonScriptToolingPath(repoPath: string): boolean {
  const path = normalizeRepoPath(repoPath);
  return (
    path.startsWith("engine/tooling/") &&
    !SOURCE_EXT.test(path) &&
    !path.split("/").includes("fixtures")
  );
}

function addReverseEdge(reverse: Map<string, Set<string>>, target: string, importer: string): void {
  const importers = reverse.get(target);
  if (importers === undefined) reverse.set(target, new Set([importer]));
  else importers.add(importer);
}

export function buildReverseImportGraph(
  allFiles: readonly string[],
  readSource: (engineRelPath: string) => string,
): Map<string, Set<string>> {
  const fileSet = new Set(allFiles);
  const reverse = new Map<string, Set<string>>();
  for (const file of allFiles) {
    if (!SOURCE_EXT.test(file)) continue;
    const source = readSource(file);
    const dir = posix.dirname(file);
    for (const spec of extractRelativeImports(source, file)) {
      const target = posix.normalize(posix.join(dir, spec));
      addReverseEdge(reverse, target, file);
      if (target.endsWith(".js") && !fileSet.has(target)) {
        const tsTarget = target.slice(0, -3) + ".ts";
        if (fileSet.has(tsTarget)) addReverseEdge(reverse, tsTarget, file);
      }
    }
    const repoDir = posix.dirname(`engine/${file}`);
    for (const spec of extractPathLiteralSpecs(source, file)) {
      const resolved = posix.normalize(posix.join(repoDir, spec));
      if (!resolved.startsWith("engine/")) continue;
      const target = resolved.slice("engine/".length);
      if (fileSet.has(target) && !isGlobalInput(resolved)) addReverseEdge(reverse, target, file);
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
  if (parts[0] === "src" || parts[0] === "tooling") {
    if (parts.length >= 3)
      return candidates.filter((file) => file.startsWith(`${parts[0]}/${parts[1]}/`));
    const root = `${parts[0]}/`;
    return candidates.filter(
      (file) => file.startsWith(root) && !file.slice(root.length).includes("/"),
    );
  }
  return [];
}

/** The pool budget is a strict ceiling: machine limits win over the timeout estimate. */
export function selectQueueProcessShards(
  totalWeight: number,
  maxShards = MAX_QUEUE_SHARDS,
): number {
  const ideal = Math.ceil(totalWeight / TARGET_QUEUE);
  return Math.min(MAX_QUEUE_SHARDS, Math.max(MIN_QUEUE_SHARDS, Math.min(ideal, maxShards)));
}

export function queueTimeoutAdvisory(totalWeight: number, maxShards: number): string | undefined {
  // Allow 15% imbalance at 3.85 effective workers; 31 of the job's 35 minutes remain after setup.
  const needed = Math.ceil((totalWeight * 1.15) / (3.85 * 1860));
  const allowed = Math.min(MAX_QUEUE_SHARDS, Math.max(MIN_QUEUE_SHARDS, maxShards));
  return allowed < needed
    ? `Queue suite weight ${totalWeight}s needs ${needed} shards to avoid the job timeout, but the runner pool budget allows ${allowed}. If shards time out, retry when the pool is less busy or reduce process test weights.`
    : undefined;
}

export function computeShardPlan(
  files: readonly string[],
  full: boolean,
  weights: ReadonlyMap<string, number> = processWeights,
  queue?: ProcessSelectionOptions["queue"],
): { shards: string[]; shardCount: number; totalWeight: number } {
  if (files.length === 0) return { shards: [], shardCount: 0, totalWeight: 0 };
  const rawWeight = files.reduce(
    (sum, file) => sum + (weights.get(file) ?? DEFAULT_PROCESS_WEIGHT),
    0,
  );
  const totalWeight = Math.round(rawWeight * 10) / 10;
  const prShards = full
    ? MAX_PROCESS_SHARDS
    : Math.max(1, Math.ceil(rawWeight / TARGET_SHARD_WEIGHT));
  let shardCount = Math.min(MAX_PROCESS_SHARDS, files.length, prShards);
  if (queue) {
    // Without reliable weights only the pool budget may shrink the queue.
    const queueWeight = queue.weightsUnknown === true ? Infinity : rawWeight;
    shardCount = selectQueueProcessShards(queueWeight, queue.maxShards);
  }
  return {
    shards: Array.from({ length: shardCount }, (_, index) => `${index + 1}/${shardCount}`),
    shardCount,
    totalWeight,
  };
}

export function budgetAdvisory(
  files: readonly string[],
  shards: readonly string[],
  totalWeight: number,
  weights: ReadonlyMap<string, number>,
): string | undefined {
  if (shards.length === 0) return undefined;
  const buckets = Array.from({ length: shards.length }, () => ({ weight: 0, count: 0 }));
  const weighted = files.map((file) => ({ weight: weights.get(file) ?? DEFAULT_PROCESS_WEIGHT }));
  weighted.sort((a, b) => b.weight - a.weight);
  for (const { weight } of weighted) {
    const bucket = buckets.reduce((best, next) =>
      next.weight < best.weight || (next.weight === best.weight && next.count < best.count)
        ? next
        : best,
    );
    bucket.weight += weight;
    bucket.count++;
  }
  const maxShardWeight = Math.max(...buckets.map((bucket) => bucket.weight));
  return maxShardWeight > MAX_SHARD_WEIGHT_BUDGET
    ? `maxShardWeight=${maxShardWeight}s exceeds MAX_SHARD_WEIGHT_BUDGET=${MAX_SHARD_WEIGHT_BUDGET}s; shards=${shards.length} totalWeight=${totalWeight}s`
    : undefined;
}

function gitChangedPaths(repoRoot: string, base: string): string[] {
  if (base === "" || base.startsWith("-")) throw new Error(`invalid diff base: ${base}`);
  const raw = execFileSync(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"],
    { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return raw.split("\0").filter((entry) => entry !== "");
}

function discoverEngineFiles(engineRoot: string): string[] {
  return globSync("**/*", { cwd: engineRoot, exclude: ["**/node_modules/**"], withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const rel = entry.parentPath
        .slice(engineRoot.length)
        .replaceAll("\\", "/")
        .replace(/^\//u, "");
      return rel === "" ? entry.name : `${rel}/${entry.name}`;
    })
    .sort(cmp);
}

function candidateProcessTests(allFiles: readonly string[]): string[] {
  return allFiles.filter(isShardedProcessTest).sort(cmp);
}

function buildResult(
  files: readonly string[],
  full: boolean,
  reason: string,
  weights: ReadonlyMap<string, number>,
  queue?: ProcessSelectionOptions["queue"],
): ProcessSelectionResult {
  const plan = computeShardPlan(files, full, weights, queue);
  const advisory = budgetAdvisory(files, plan.shards, plan.totalWeight, weights);
  return {
    full,
    reason,
    files,
    ...plan,
    ...(advisory === undefined ? {} : { budgetAdvisory: advisory }),
  };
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

function isJsonFragmentPath(repoPath: string, prefix: string): boolean {
  const path = normalizeRepoPath(repoPath);
  if (!path.startsWith(prefix)) return false;
  const name = path.slice(prefix.length);
  return (
    !name.startsWith(".") && name.endsWith(".json") && !name.includes("/") && !name.includes("..")
  );
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function readFragmentText(
  repoPath: string,
  engineRoot: string,
  customReader: ((engineRelPath: string) => string) | undefined,
): { ok: true; text: string | undefined } | { ok: false; reason: string } {
  const engineRelPath = repoPath.slice("engine/".length);
  if (customReader !== undefined) {
    try {
      return { ok: true, text: customReader(engineRelPath) };
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return { ok: true, text: undefined };
      return { ok: false, reason: `weight fragment read failed ${repoPath}: ${String(error)}` };
    }
  }
  const fullPath = join(engineRoot, engineRelPath);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(fullPath);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return { ok: true, text: undefined };
    return { ok: false, reason: `weight fragment stat failed ${repoPath}: ${String(error)}` };
  }
  if (!stat.isFile()) {
    return { ok: false, reason: `weight fragment must be a regular file: ${repoPath}` };
  }
  try {
    return { ok: true, text: readFileSync(fullPath, "utf8") };
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return { ok: true, text: undefined };
    return { ok: false, reason: `weight fragment read failed ${repoPath}: ${String(error)}` };
  }
}

function readFragmentTests(
  fragmentPaths: readonly string[],
  engineRoot: string,
  customReader: ((engineRelPath: string) => string) | undefined,
  candidateSet: ReadonlySet<string>,
): { ok: true; files: string[] } | { ok: false; reason: string } {
  const selected = new Set<string>();
  if (fragmentPaths.length > 0 && candidateSet.has(SELECTOR_TEST)) selected.add(SELECTOR_TEST);
  for (const repoPath of fragmentPaths) {
    const read = readFragmentText(repoPath, engineRoot, customReader);
    if (!read.ok) return read;
    if (read.text === undefined) continue;
    let parsed: Map<string, number>;
    try {
      parsed = parseWeightFragment(read.text, repoPath);
    } catch (error) {
      return { ok: false, reason: `invalid weight fragment ${repoPath}: ${String(error)}` };
    }
    for (const key of parsed.keys()) {
      if (!candidateSet.has(key)) {
        return {
          ok: false,
          reason: `weight fragment ${repoPath} references non-eligible test: ${key}`,
        };
      }
      selected.add(key);
    }
  }
  return { ok: true, files: [...selected].sort(cmp) };
}

function classifyChangedPaths(
  rawChanged: readonly string[],
):
  | { ok: true; engineChanged: string[]; weightFragments: string[]; loaderInputs: string[] }
  | { ok: false; reason: string } {
  const engineChanged: string[] = [];
  const weightFragments: string[] = [];
  const loaderInputs = new Set<string>();
  for (const entry of rawChanged) {
    const path = normalizeRepoPath(entry);
    if (path === "") continue;
    if (isGlobalInput(path)) return { ok: false, reason: `global input: ${path}` };
    if (path === ".github/workflows/native-engine.yml") {
      loaderInputs.add(BUILD_LIST_TEST);
      continue;
    }
    if (path === "engine/tooling/test-timing/process-weights.json") {
      loaderInputs.add(SELECTOR_TEST);
      continue;
    }
    if (isJsonFragmentPath(path, WEIGHTS_FRAGMENT_PREFIX)) {
      weightFragments.push(path);
      continue;
    }
    if (isJsonFragmentPath(path, KNIP_FRAGMENT_PREFIX)) {
      loaderInputs.add(KNIP_LOADER);
      continue;
    }
    if (isNonScriptToolingPath(path))
      return { ok: false, reason: `non-script tooling path: ${path}` };
    if (isIgnoredPath(path)) continue;
    if (isEngineScopedPath(path)) {
      engineChanged.push(path.slice("engine/".length));
      continue;
    }
    return { ok: false, reason: `unknown path: ${path}` };
  }
  return { ok: true, engineChanged, weightFragments, loaderInputs: [...loaderInputs] };
}

function reverseClosure(
  seeds: readonly string[],
  reverse: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const seen = new Set<string>(seeds);
  const stack = [...seeds];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    for (const importer of reverse.get(node) ?? []) {
      if (!seen.has(importer)) {
        seen.add(importer);
        stack.push(importer);
      }
    }
  }
  return seen;
}

// Handoff guards for non-test edits under src/commands* and src/slice-router/: a ported
// command that leaves a stale handoff test fails here on the PR, not in a queue batch.
const COMMAND_ROUTER_GUARD_TESTS = [
  MUST_ANSWER_TEST,
  "src/slice-router/wire-native.process.test.ts",
  "src/commands-routing/select-discovery.process.test.ts",
];

function collectSelectedTests(
  engineChanged: readonly string[],
  loaderInputs: readonly string[],
  candidates: readonly string[],
  reverse: ReadonlyMap<string, ReadonlySet<string>>,
): string[] | undefined {
  const candidateSet = new Set(candidates);
  const visited = reverseClosure([...engineChanged, ...loaderInputs], reverse);
  const selected = new Set<string>();
  for (const node of visited) {
    if (candidateSet.has(node)) selected.add(node);
  }
  if (visited.has(TEST_RUNNER)) return undefined;
  if (candidateSet.has(BUILD_LIST_TEST) && BUILD_ENTRIES.some((entry) => visited.has(entry)))
    selected.add(BUILD_LIST_TEST);
  for (const rel of engineChanged) {
    for (const file of subtreeTests(rel, candidates)) selected.add(file);
    const touchesCommandsOrRouter =
      rel.startsWith("src/commands") || rel.startsWith("src/slice-router/");
    if (!isTestFile(rel) && touchesCommandsOrRouter) {
      for (const file of COMMAND_ROUTER_GUARD_TESTS) {
        if (candidateSet.has(file)) selected.add(file);
      }
    }
  }
  if (candidateSet.has(UNBUNDLED_SMOKE_TEST) && selected.size > 0) {
    const bundleConsumers = reverseClosure([TEST_CLI_ENTRY_FILE], reverse);
    if ([...selected].some((file) => bundleConsumers.has(file))) {
      selected.add(UNBUNDLED_SMOKE_TEST);
    }
  }
  return [...selected].sort(cmp);
}

function findInvalidFragmentKey(
  fragments: ReadonlyMap<string, ReadonlyMap<string, number>>,
  candidateSet: ReadonlySet<string>,
): { fragment: string; key: string } | undefined {
  for (const [name, entries] of fragments) {
    for (const key of entries.keys()) {
      if (!candidateSet.has(key)) return { fragment: name, key };
    }
  }
  return undefined;
}

function loadSelectionWeights(
  options: ProcessSelectionOptions,
  engineRoot: string,
  candidateSet: ReadonlySet<string>,
): { ok: true; weights: ReadonlyMap<string, number> } | { ok: false; reason: string } {
  if (options.weights !== undefined) return { ok: true, weights: options.weights };
  const inspectDisk = options.allFiles === undefined || options.repoRoot !== undefined;
  try {
    if (!inspectDisk) return { ok: true, weights: new Map(processWeights) };
    const loaded = loadProcessWeights(join(engineRoot, "tooling/test-timing"), {
      isAllowedKey: isShardedProcessTest,
      observed: process.env["AO_PROCESS_WEIGHT_OVERRIDES"],
    });
    const invalid = findInvalidFragmentKey(loaded.fragments, candidateSet);
    if (invalid !== undefined) {
      return {
        ok: false,
        reason: `weight fragment ${WEIGHTS_FRAGMENT_PREFIX}${invalid.fragment} references non-eligible test: ${invalid.key}`,
      };
    }
    return { ok: true, weights: loaded.weights };
  } catch (error) {
    return { ok: false, reason: `process weights failed: ${String(error)}` };
  }
}

export function selectProcessTests(options: ProcessSelectionOptions): ProcessSelectionResult {
  const repoRoot = options.repoRoot ?? resolve(import.meta.dirname, "../..");
  const engineRoot = join(repoRoot, "engine");
  const allFiles = options.allFiles ?? discoverEngineFiles(engineRoot);
  const candidates = candidateProcessTests(allFiles);
  const candidateSet = new Set(candidates);
  const loadedWeights = loadSelectionWeights(options, engineRoot, candidateSet);
  if (!loadedWeights.ok) {
    return buildResult(
      candidates,
      true,
      loadedWeights.reason,
      new Map(),
      options.queue && { ...options.queue, weightsUnknown: true },
    );
  }
  const weights = loadedWeights.weights;
  if (options.queue) return buildResult(candidates, true, "queue", weights, options.queue);
  const failClosed = (reason: string) => buildResult(candidates, true, reason, weights);
  if (options.event !== "pull_request") {
    return failClosed(`event=${options.event === "" ? "unknown" : options.event}`);
  }
  const diff = resolveChangedPaths(options, repoRoot);
  if (!diff.ok) return failClosed(diff.reason);
  const classified = classifyChangedPaths(diff.paths);
  if (!classified.ok) return failClosed(classified.reason);
  const hasCodeInputs = classified.engineChanged.length > 0 || classified.loaderInputs.length > 0;
  if (!hasCodeInputs && classified.weightFragments.length === 0) {
    return buildResult([], false, "no engine paths changed", weights);
  }
  const fragmentSelection = readFragmentTests(
    classified.weightFragments,
    engineRoot,
    options.readSource,
    candidateSet,
  );
  if (!fragmentSelection.ok) return failClosed(fragmentSelection.reason);
  const selected = (files: readonly string[], reason: string) => {
    const full = candidates.length > 0 && files.length === candidates.length;
    return buildResult(files, full, full ? "selection covered all process tests" : reason, weights);
  };
  if (!hasCodeInputs) return selected(fragmentSelection.files, "weight fragment");
  const readSource =
    options.readSource ??
    ((engineRelPath: string) => readFileSync(join(engineRoot, engineRelPath), "utf8"));
  let reverse: Map<string, Set<string>>;
  try {
    reverse = buildReverseImportGraph(allFiles, readSource);
  } catch (error) {
    return failClosed(`import graph failed: ${String(error)}`);
  }
  const codeFiles = collectSelectedTests(
    classified.engineChanged,
    classified.loaderInputs,
    candidates,
    reverse,
  );
  if (codeFiles === undefined) return failClosed(`input of ${TEST_RUNNER}`);
  const files = [...new Set([...codeFiles, ...fragmentSelection.files])].sort(cmp);
  return selected(files, "selective");
}

async function queueOptions(
  enabled: boolean,
  cap: string | undefined,
  event: string,
): Promise<ProcessSelectionOptions["queue"]> {
  if (cap === undefined) {
    // An environment variable, not a flag: main's workflow must still run a candidate that reverts this.
    const poolConfig = process.env["RUNNER_POOL_CONFIG"] ?? "";
    if (poolConfig !== "" && event !== "pull_request" && (enabled || event !== "")) {
      const path = resolve(import.meta.dirname, "../..", poolConfig);
      return { maxShards: await readQueueShardBudget(path) };
    }
    return enabled ? { maxShards: MAX_QUEUE_SHARDS } : undefined;
  }
  if (!enabled || !/^\d+$/u.test(cap) || !Number.isSafeInteger(Number(cap))) {
    throw new Error("Use --queue --max-shards <non-negative integer> or omit --max-shards.");
  }
  return { maxShards: Number(cap) };
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    options: {
      queue: { type: "boolean", default: false },
      "max-shards": { type: "string" },
      event: { type: "string", default: "" },
      base: { type: "string", default: "" },
      "github-output": { type: "string" },
      "write-files": { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const queue = await queueOptions(values.queue, values["max-shards"], values.event);
  let result: ProcessSelectionResult;
  try {
    result = selectProcessTests({ event: values.event, base: values.base, queue });
  } catch (error) {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const candidates = candidateProcessTests(discoverEngineFiles(join(repoRoot, "engine")));
    result = buildResult(
      candidates,
      true,
      `selector error: ${String(error)}`,
      new Map(),
      queue && { ...queue, weightsUnknown: true },
    );
  }
  if (queue && result.shardCount >= CAPACITY_WARNING_SHARDS) {
    console.warn(
      `::warning::Queue capacity: ${result.shardCount} shards for ${result.totalWeight}s. Review runner capacity and process test weights.`,
    );
  }
  const timeoutAdvisory = queue && queueTimeoutAdvisory(result.totalWeight, queue.maxShards);
  if (timeoutAdvisory !== undefined) console.warn(`::warning::${timeoutAdvisory}`);
  if (result.budgetAdvisory !== undefined) console.warn(`advisory: ${result.budgetAdvisory}`);
  const errPrefix = [
    "missing ",
    "git diff failed",
    "import graph failed",
    "process weights failed",
    "selector error",
  ];
  if (
    (values.event === "pull_request" || queue !== undefined) &&
    result.full &&
    errPrefix.some((p) => result.reason.startsWith(p))
  ) {
    console.warn(
      `::warning::Process test selection failed closed (${result.reason}); running all shards.`,
    );
  }
  if (values["github-output"] !== undefined && values["github-output"] !== "") {
    const out = `shards=${JSON.stringify(result.shards)}\nshard_count=${result.shardCount}\nfull=${result.full}\n`;
    appendFileSync(values["github-output"], out, "utf8");
  }
  if (values["write-files"] !== undefined && values["write-files"] !== "") {
    writeFileSync(
      values["write-files"],
      result.files.length > 0 ? `${result.files.join("\n")}\n` : "",
      "utf8",
    );
  }
  if (values.json) console.log(JSON.stringify(result));
  else {
    console.log(
      `process-selection: full=${result.full} files=${result.files.length} weight=${result.totalWeight}s shards=${JSON.stringify(result.shards)} reason=${result.reason}`,
    );
  }
}

if (import.meta.main) await runCli();
