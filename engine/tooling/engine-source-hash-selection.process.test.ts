import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import {
  SOURCE_HASH_INPUTS,
  computeSourceHash,
  sourceInputSelectionPaths,
  walkClosure,
  type RepoSnapshot,
  type SourceHashInput,
} from "./engine-source-hash.ts";

function parseSelectionPaths(workflowText: string, workflowFile: string): string[] {
  const marker = 'if git diff --quiet --no-renames "$CANDIDATE_BASE" HEAD -- \\\n';
  const parts = workflowText.split(marker);
  assert.equal(parts.length, 2, `expected single selection git diff block in ${workflowFile}`);
  const lines = (parts[1] ?? "").split("\n");
  const specs: string[] = [];
  for (const line of lines) {
    const match = /^\s*'([\w./*:-]+)' *(\\)?$/u.exec(line);
    if (match === null) break;
    specs.push(match[1] ?? "");
    if (match[2] === undefined) break;
  }
  return specs;
}

function parseNativeBuildPaths(workflowText: string): string[] {
  const match = /\bnative_build=\(\n([\s\S]*?)\n *\)\n/u.exec(workflowText);
  assert.ok(match, "expected native_build=(...) array in .github/workflows/native-engine.yml");
  return (match[1] ?? "")
    .split("\n")
    .map((line) => /^\s*'([^']+)'\s*$/u.exec(line)?.[1] ?? "")
    .filter((entry) => entry !== "");
}

function matchesSelection(path: string, specs: readonly string[]): boolean {
  const normalized = path.replace(/\/$/u, "");
  return specs.some((spec) => {
    if (spec.startsWith(":(glob)")) {
      const pattern = spec
        .slice(":(glob)".length)
        .replaceAll(/[.+^${}()|[\]\\]/gu, "\\$&")
        .replaceAll("**/", "(?:.*/)?")
        .replaceAll("*", "[^/]*");
      return new RegExp(`^${pattern}$`, "u").test(normalized);
    }
    if (spec.endsWith("/")) {
      const prefix = spec.slice(0, -1);
      return normalized === prefix || normalized.startsWith(`${prefix}/`);
    }
    if (spec.includes("*")) {
      const pattern = spec.replaceAll(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("*", "[^/]*");
      return new RegExp(`^${pattern}$`, "u").test(normalized);
    }
    return normalized === spec;
  });
}

// Per step3-design.md appendix, SOURCE_HASH_INPUTS, ts-selection, and native-selection
// cover one set of paths; native_build is narrower on pull_request because merge_group
// runs engine/src/ and engine/tooling/guard/, and allows non-binary setup/validation files.
function assertSelectionCoverage(
  expandedSPaths: readonly string[],
  coveredByS: ReadonlySet<string>,
  tracked: readonly string[],
  tsSpecs: readonly string[],
  nativeSpecs: readonly string[],
  nativeBuildSpecs: readonly string[],
): void {
  const tsFile = ".github/workflows/typescript.yml";
  const nativeFile = ".github/workflows/native-engine.yml";
  for (const path of expandedSPaths) {
    assert.ok(
      matchesSelection(path, tsSpecs),
      `S input ${path} missing from ts-selection (${tsFile})`,
    );
    assert.ok(
      matchesSelection(path, nativeSpecs),
      `S input ${path} missing from native-selection (${nativeFile})`,
    );
    if (!path.startsWith("engine/src/") && !path.startsWith("engine/tooling/guard/")) {
      assert.ok(
        matchesSelection(path, nativeBuildSpecs),
        `S build-chain input ${path} missing from native_build (${nativeFile})`,
      );
    }
  }
  const nonBinaryAllowlist = new Set(["scripts/worktree-setup.sh", "tools/validation_key.py"]);
  for (const path of tracked) {
    if (
      !matchesSelection(path, nativeBuildSpecs) ||
      /\.test\.[^/]+$/u.test(path) ||
      nonBinaryAllowlist.has(path)
    )
      continue;
    assert.ok(
      coveredByS.has(path),
      `native_build path ${path} (${nativeFile}) not covered by SOURCE_HASH_INPUTS`,
    );
  }
  for (const [workflowFile, specs] of [
    [tsFile, tsSpecs],
    [nativeFile, nativeSpecs],
  ] as const) {
    for (const spec of specs) {
      if (!spec.startsWith(".github/workflows/") || spec === tsFile) continue;
      assert.ok(
        coveredByS.has(spec),
        `workflow path ${spec} (${workflowFile}) not covered by SOURCE_HASH_INPUTS`,
      );
    }
  }
}

void test("selection coverage fails when an S input is missing from ts-selection, native-selection, or native_build", () => {
  const sInputs = [
    ".nvmrc",
    "engine/src/native.ts",
    "engine/tooling/build-node-bundle.ts",
    "engine/tooling/scratch-root.ts",
    "engine/tooling/cross/",
    "engine/tooling/cross/package.json",
    "engine/tooling/guard/hook.ts",
    ".github/workflows/engine-release.yml",
  ];
  const covered = new Set(sInputs);
  const fullSpecs = [
    ".nvmrc",
    "engine/src/",
    "engine/tooling/build-node-bundle.ts",
    "engine/tooling/scratch-root.ts",
    "engine/tooling/cross/",
    "engine/tooling/guard/",
    ".github/workflows/engine-release.yml",
  ];
  const buildSpecs = [
    ".nvmrc",
    "engine/tooling/build-node-bundle.ts",
    "engine/tooling/scratch-root.ts",
    "engine/tooling/cross/",
    ".github/workflows/engine-release.yml",
  ];
  assertSelectionCoverage(sInputs, covered, sInputs, fullSpecs, fullSpecs, buildSpecs);
  for (const drop of [".nvmrc", "engine/tooling/scratch-root.ts", "engine/tooling/cross/"]) {
    const shrunk = fullSpecs.filter((s) => s !== drop);
    assert.throws(
      () => assertSelectionCoverage(sInputs, covered, sInputs, shrunk, fullSpecs, buildSpecs),
      /missing from ts-selection/u,
    );
    assert.throws(
      () => assertSelectionCoverage(sInputs, covered, sInputs, fullSpecs, shrunk, buildSpecs),
      /missing from native-selection/u,
    );
  }
  const shrunkBuild = buildSpecs.filter((s) => s !== "engine/tooling/build-node-bundle.ts");
  assert.throws(
    () => assertSelectionCoverage(sInputs, covered, sInputs, fullSpecs, fullSpecs, shrunkBuild),
    /missing from native_build/u,
  );
  for (const drop of ["engine/src/", "engine/tooling/guard/"]) {
    const shrunk = fullSpecs.filter((s) => s !== drop);
    assert.throws(
      () => assertSelectionCoverage(sInputs, covered, sInputs, shrunk, fullSpecs, buildSpecs),
      /missing from ts-selection/u,
    );
    assert.throws(
      () => assertSelectionCoverage(sInputs, covered, sInputs, fullSpecs, shrunk, buildSpecs),
      /missing from native-selection/u,
    );
  }
  const extraBuildPath = "engine/tooling/extra-build.ts";
  assert.throws(
    () =>
      assertSelectionCoverage(
        sInputs,
        covered,
        [...sInputs, extraBuildPath],
        fullSpecs,
        fullSpecs,
        [...buildSpecs, extraBuildPath],
      ),
    /native_build path engine\/tooling\/extra-build\.ts .* not covered by SOURCE_HASH_INPUTS/u,
  );
  const extraWorkflow = ".github/workflows/other.yml";
  assert.throws(
    () =>
      assertSelectionCoverage(
        sInputs,
        covered,
        sInputs,
        [...fullSpecs, extraWorkflow],
        fullSpecs,
        buildSpecs,
      ),
    /workflow path \.github\/workflows\/other\.yml .* not covered by SOURCE_HASH_INPUTS/u,
  );
  assert.throws(
    () =>
      assertSelectionCoverage(
        sInputs,
        covered,
        sInputs,
        fullSpecs,
        [...fullSpecs, extraWorkflow],
        buildSpecs,
      ),
    /workflow path \.github\/workflows\/other\.yml .* not covered by SOURCE_HASH_INPUTS/u,
  );
});

void test("SOURCE_HASH_INPUTS, ts-selection, and native-selection agree on all S inputs and native build paths", () => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" })
    .split("\0")
    .filter((p) => p !== "");
  const realSnapshot: RepoSnapshot = {
    files: new Map(tracked.map((p) => [p, () => readFileSync(resolve(repoRoot, p), "utf8")])),
  };
  const realHash = computeSourceHash(realSnapshot, SOURCE_HASH_INPUTS);
  const workflowPinPaths = SOURCE_HASH_INPUTS.filter(
    (input): input is Extract<SourceHashInput, { kind: "workflow-pins" }> =>
      input.kind === "workflow-pins",
  ).map((input) => input.path);
  const expandedSPaths = [
    ...new Set([...sourceInputSelectionPaths(), ...realHash.files, ...workflowPinPaths]),
  ];
  assert.ok(realHash.files.length > 0);
  const coveredByS = new Set([...realHash.files, ...workflowPinPaths]);

  for (const entry of ["engine/tooling/native-build.ts", "engine/tooling/build-node-bundle.ts"]) {
    assert.ok(
      SOURCE_HASH_INPUTS.some((input) => input.kind === "closure" && input.entry === entry),
      `build entry ${entry} must be a closure entry in SOURCE_HASH_INPUTS`,
    );
  }

  const tsFile = ".github/workflows/typescript.yml";
  const nativeFile = ".github/workflows/native-engine.yml";
  const tsSpecs = parseSelectionPaths(readFileSync(resolve(repoRoot, tsFile), "utf8"), tsFile);
  const nativeText = readFileSync(resolve(repoRoot, nativeFile), "utf8");
  const nativeSpecs = parseSelectionPaths(nativeText, nativeFile);
  const nativeBuildSpecs = parseNativeBuildPaths(nativeText);
  assertSelectionCoverage(
    expandedSPaths,
    coveredByS,
    tracked,
    tsSpecs,
    nativeSpecs,
    nativeBuildSpecs,
  );
});

void test("native_build selects every file that native-build.ts imports, also from engine/src", () => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  // The workflow gives the same pathspecs to `git diff`, so git decides here too.
  const listed = (...specs: string[]) =>
    execFileSync("git", ["ls-files", "-z", "--", ...specs], { cwd: repoRoot, encoding: "utf8" })
      .split("\0")
      .filter((path) => path !== "");
  const entry = "engine/tooling/native-build.ts";
  const read = (path: string) => readFileSync(resolve(repoRoot, path), "utf8");
  const files = new Map(listed().map((path) => [path, () => read(path)]));
  const missing = (specs: readonly string[], source = read(entry)) => {
    const closure = new Set<string>();
    walkClosure(entry, { files: new Map(files).set(entry, () => source) }, closure);
    const selected = new Set(listed(...specs));
    return [...closure].filter((path) => !selected.has(path)).sort();
  };

  const specs = parseNativeBuildPaths(read(".github/workflows/native-engine.yml"));
  assert.deepEqual(missing(specs), []);
  const identity = "engine/tooling/build-identity.ts";
  const shrunk = specs.filter((spec) => spec !== identity);
  assert.equal(shrunk.length, specs.length - 1);
  assert.deepEqual(missing(shrunk), [identity]);
  assert.deepEqual(missing(["engine/tooling/"], 'import "./local-priority.ts";\n'), [
    "engine/src/lifecycle-supervisor.ts",
  ]);
});
