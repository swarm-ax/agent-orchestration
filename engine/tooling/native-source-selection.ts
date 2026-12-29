import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

import {
  computeSourceHash,
  parseAst,
  runGit,
  snapshotAtCommit,
  sourceInputSelectionPaths,
  walkClosure,
  type RepoSnapshot,
} from "./engine-source-hash.ts";

const ZERO_SHA = /^0+$/u;
const RUN_TESTS_PATH = "engine/tooling/run-tests.ts";

export const CROSS_WORKFLOW_PATHS = new Set([
  ".github/workflows/native-engine.yml",
  ".github/workflows/engine-release.yml",
  "scripts/worktree-setup.sh",
  "tools/validation_key.py",
  "tools/ci_diff_base.py",
  "engine/tooling/engine-source-hash.ts",
  "engine/tooling/native-source-selection.ts",
]);

export const HOST_TEST_EXACT = new Set([
  "tests/test_review_shadow.py",
  "tests/test_command_api.py",
  "tests/__init__.py",
  "tests/harness_fixture_evidence.py",
  "tests/hold_actions.py",
  "tests/test_behaviour.py",
  "tests/test_land_receipts.py",
  "tests/test_merge_update_226.py",
  "tests/test_output_contract.py",
  "tests/test_retro_stack.py",
  "tools/behaviour.py",
  "tools/performance.py",
  "tools/performance_workers.py",
  "tools/suite_weights.py",
  "tools/test_scratch.py",
  "engine/tooling/bridge_checks.py",
  "engine/bridge.py",
  "engine/src/cli.ts",
  "engine/src/cli-routes.ts",
  RUN_TESTS_PATH,
  "engine/tooling/test-timing/process-weights.json",
  "skills/agent-orchestration/SKILL.md",
  "skills/agent-orchestration/catalog.yaml",
]);

export const HOST_TEST_PREFIXES = [
  "tests/test_engine_",
  "tests/test_projection_",
  "tests/test_index_",
  "tests/_",
  "tests/fixtures/",
  "engine/contracts/",
  "engine/tooling/parity/",
  "engine/src/slice-router/host-shape/",
  "engine/src/index-store/",
  "skills/agent-orchestration/assets/",
  "skills/agent-orchestration/scripts/",
] as const;

export const HOST_CLOSURE_ENTRIES = [
  "engine/tooling/projection-parity.ts",
  "engine/src/index-store/entry.ts",
  "engine/tooling/daemon-client-benchmark.ts",
  "engine/tooling/daemon-client-probe.ts",
  "engine/tooling/daemon-client-native.process.test.ts",
  "engine/tooling/native-rpc.process.test.ts",
  "engine/tooling/policy-native-probe.ts",
  "engine/tooling/parity/must-native.ts",
  "engine/tooling/parity/installed-dispatch.ts",
  "engine/tooling/parity/tick-runs-native-probe.ts",
  "engine/tooling/parity/git-watch-native-probe.ts",
  "engine/tooling/parity/manifest-native-probe.ts",
  "engine/tooling/parity/read-journal-native-probe.ts",
  "engine/tooling/parity/ledger-scan-native-probe.ts",
  "engine/tooling/parity/record-reason-native-probe.ts",
  "engine/tooling/parity/stdin-flow-native-probe.ts",
  "engine/src/daemon.ts",
  RUN_TESTS_PATH,
] as const;

export type NativeSelectionInput = {
  baseHash: string | undefined;
  headHash: string | undefined;
  changedPaths: readonly string[] | undefined;
  priorHost: boolean;
  nativeTests: ReadonlySet<string>;
  hostClosure: ReadonlySet<string>;
};

export type NativeSelectionResult = {
  run_suite: "true" | "false";
  run_host: "true" | "false";
  run_cross: "true" | "false";
  reason: string;
};

type AstNode = { type: string; [key: string]: unknown };
const isNode = (v: unknown): v is AstNode =>
  typeof v === "object" && v !== null && typeof (v as AstNode).type === "string";

function readSetLiteralStrings(init: unknown, filename: string): string[] {
  if (!isNode(init) || init.type !== "NewExpression")
    throw new Error(`NATIVE_TESTS in ${filename} must be new Set([...])`);
  if (!isNode(init.callee) || init.callee.name !== "Set")
    throw new Error(`NATIVE_TESTS in ${filename} must be new Set([...])`);
  const args: readonly unknown[] = Array.isArray(init.arguments) ? init.arguments : [];
  const arg: unknown = args.length === 1 ? args[0] : undefined;
  if (!isNode(arg) || arg.type !== "ArrayExpression" || !Array.isArray(arg.elements))
    throw new Error(`NATIVE_TESTS in ${filename} must pass a literal array`);
  const items: string[] = [];
  for (const el of arg.elements) {
    if (!isNode(el) || el.type !== "Literal" || typeof el.value !== "string" || el.value === "")
      throw new Error(`NATIVE_TESTS in ${filename} contains a non-literal element`);
    items.push(el.value.startsWith("engine/") ? el.value : `engine/${el.value}`);
  }
  if (items.length === 0) throw new Error(`NATIVE_TESTS in ${filename} is empty`);
  return items;
}

export function extractNativeTests(source: string, filename = RUN_TESTS_PATH): string[] {
  const { program } = parseAst(source, filename);
  const body: readonly unknown[] = Array.isArray(program.body) ? program.body : [];
  for (const rawStmt of body) {
    const stmt: unknown =
      isNode(rawStmt) && rawStmt.type === "ExportNamedDeclaration" ? rawStmt.declaration : rawStmt;
    if (!isNode(stmt) || stmt.type !== "VariableDeclaration" || !Array.isArray(stmt.declarations))
      continue;
    for (const decl of stmt.declarations) {
      if (isNode(decl) && isNode(decl.id) && decl.id.name === "NATIVE_TESTS")
        return readSetLiteralStrings(decl.init, filename);
    }
  }
  throw new Error(`NATIVE_TESTS not found in ${filename}`);
}

export function isHostTestPath(
  path: string,
  nativeTests: ReadonlySet<string>,
  hostClosure: ReadonlySet<string>,
): boolean {
  if (HOST_TEST_EXACT.has(path) || nativeTests.has(path) || hostClosure.has(path)) return true;
  return HOST_TEST_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function decideNativeSelection(input: NativeSelectionInput): NativeSelectionResult {
  const { baseHash, headHash, changedPaths, priorHost, nativeTests, hostClosure } = input;
  if (
    baseHash === undefined ||
    baseHash === "" ||
    headHash === undefined ||
    headHash === "" ||
    changedPaths === undefined
  ) {
    return {
      run_suite: "true",
      run_host: "true",
      run_cross: "true",
      reason: "fail-closed: missing source hash or changed paths",
    };
  }
  const hostValue: "true" | "false" = priorHost ? "false" : "true";
  if (baseHash !== headHash) {
    return {
      run_suite: "true",
      run_host: hostValue,
      run_cross: "true",
      reason: `source hash changed (${baseHash} -> ${headHash})`,
    };
  }
  if (changedPaths.some((p) => CROSS_WORKFLOW_PATHS.has(p))) {
    return {
      run_suite: "true",
      run_host: hostValue,
      run_cross: "true",
      reason: `source hash unchanged (${headHash}) but native workflow/selection path changed`,
    };
  }
  if (changedPaths.some((p) => isHostTestPath(p, nativeTests, hostClosure))) {
    return {
      run_suite: "false",
      run_host: hostValue,
      run_cross: "false",
      reason: `source hash unchanged (${headHash}); host/skill test input changed`,
    };
  }
  return {
    run_suite: "false",
    run_host: "false",
    run_cross: "false",
    reason: `source hash unchanged (${headHash}) and no host/skill test inputs changed`,
  };
}

function collectHostInputs(
  snapshots: readonly RepoSnapshot[],
  nativeTests: Set<string>,
  hostClosure: Set<string>,
): void {
  for (const snap of snapshots) {
    const reader = snap.files.get(RUN_TESTS_PATH);
    if (reader === undefined) throw new Error(`${RUN_TESTS_PATH} missing from snapshot`);
    const parsed = extractNativeTests(reader());
    for (const entry of parsed) nativeTests.add(entry);
    const perSnap = new Set<string>();
    for (const entry of [...HOST_CLOSURE_ENTRIES, ...parsed]) walkClosure(entry, snap, perSnap);
    for (const file of perSnap) hostClosure.add(file);
  }
}

export function selectNativeJobs(
  root: string,
  options: { baseRef?: string | undefined; headRef?: string | undefined; priorHost?: boolean } = {},
): NativeSelectionResult {
  const baseRef = options.baseRef ?? "";
  const headRef = options.headRef ?? "HEAD";
  const priorHost = options.priorHost === true;
  if (baseRef === "" || ZERO_SHA.test(baseRef)) {
    return {
      run_suite: "true",
      run_host: "true",
      run_cross: "true",
      reason: "fail-closed: missing or zero candidate base SHA",
    };
  }
  try {
    const baseCommit = runGit(root, ["rev-parse", "--verify", `${baseRef}^{commit}`]).trim();
    const headCommit = runGit(root, ["rev-parse", "--verify", `${headRef}^{commit}`]).trim();
    const cache = new Map<string, string>();
    const selected = sourceInputSelectionPaths();
    const specs = ["engine", ...selected.filter((p) => !p.startsWith("engine/"))];
    const fixed = new Set(selected);
    const baseSnap = snapshotAtCommit(root, baseCommit, cache, specs, fixed);
    const headSnap = snapshotAtCommit(root, headCommit, cache, specs, fixed);
    const baseHash = computeSourceHash(baseSnap).fullHash;
    const headHash = computeSourceHash(headSnap).fullHash;
    const changedPaths = runGit(root, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      baseCommit,
      headCommit,
    ])
      .split("\0")
      .filter((p) => p !== "");
    const nativeTests = new Set<string>();
    const hostClosure = new Set<string>();
    if (baseHash === headHash && !changedPaths.some((p) => CROSS_WORKFLOW_PATHS.has(p)))
      collectHostInputs([baseSnap, headSnap], nativeTests, hostClosure);
    return decideNativeSelection({
      baseHash,
      headHash,
      changedPaths,
      priorHost,
      nativeTests,
      hostClosure,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      run_suite: "true",
      run_host: "true",
      run_cross: "true",
      reason: `fail-closed: ${msg}`,
    };
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      base: { type: "string" },
      head: { type: "string" },
      root: { type: "string" },
      "prior-host": { type: "boolean" },
    },
  });
  const root =
    values.root !== undefined ? resolve(values.root) : resolve(import.meta.dirname, "../..");
  const baseRef = values.base ?? process.env.CANDIDATE_BASE ?? "";
  const headRef = values.head ?? "HEAD";
  const priorHost = values["prior-host"] === true || process.env.PRIOR_HOST === "true";
  const result = selectNativeJobs(root, { baseRef, headRef, priorHost });
  if (result.reason.startsWith("fail-closed:")) console.log(`::warning::${result.reason}`);
  else console.log(`Native source selection: ${result.reason}`);
  const lines = `run_suite=${result.run_suite}\nrun_host=${result.run_host}\nrun_cross=${result.run_cross}\n`;
  const outPath = process.env.GITHUB_OUTPUT ?? "";
  if (outPath !== "") appendFileSync(outPath, lines, "utf8");
  else process.stdout.write(lines);
}
