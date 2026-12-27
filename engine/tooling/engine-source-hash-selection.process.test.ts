import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import test from "node:test";

import {
  SOURCE_HASH_INPUTS,
  computeSourceHash,
  extractRelativeImports,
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
  const entries = (match[1] ?? "").split("\n").flatMap((line) => {
    if (/^\s*(?:#.*)?$/u.test(line)) return [];
    const entry = /^\s*'((?::\(glob\))?[\w./*-]+)'\s*$/u.exec(line)?.[1];
    assert.ok(entry !== undefined, `cannot read native_build entry: ${line.trim()}`);
    return [entry];
  });
  assert.ok(entries.length > 0, "native_build is empty");
  return entries;
}

// Git's `*` also crosses `/`; this one does not. For native_build, git decides whether the list selects each
// build input, because a miss there skips a needed build. This matcher finds listed files that are not build
// inputs. It stays narrow so that an unrelated file under `native-build-notes/` does not fail its PR: a file
// that only git matches costs one extra build.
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
    if (spec.includes("*")) {
      const pattern = spec.replaceAll(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("*", "[^/]*");
      return new RegExp(`^${pattern}$`, "u").test(normalized);
    }
    const folder = spec.replace(/\/$/u, "");
    return normalized === folder || normalized.startsWith(`${folder}/`);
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
  const withoutSlash = buildSpecs.map((spec) => spec.replace(/\/$/u, ""));
  assertSelectionCoverage(sInputs, covered, sInputs, fullSpecs, fullSpecs, withoutSlash);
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

void test("the native_build parser stops at an entry that it cannot read", () => {
  const parse = (...lines: string[]) =>
    parseNativeBuildPaths(`  native_build=(\n${lines.join("\n")}\n  )\n`);
  const read = [
    "'engine/a.ts'",
    "",
    "  # why",
    "  ':(glob)engine/**/b.yaml'",
    "'engine/c*'",
    "'d/'",
  ];
  assert.deepEqual(parse(...read), ["engine/a.ts", ":(glob)engine/**/b.yaml", "engine/c*", "d/"]);
  for (const line of [
    '":(exclude)engine/a.ts"',
    "':(exclude)engine/a.ts'",
    "':!engine/a.ts'",
    "':^engine/a.ts'",
    "':(glob,exclude)engine/a.ts'",
    '"engine/b.ts"',
    "engine/b.ts",
    "'engine/b.ts' 'engine/c.ts'",
    "'engine/[ab].ts'",
    '"${more[@]}"',
  ])
    assert.throws(() => parse("'engine/a.ts'", line), /cannot read native_build entry/u, line);
  assert.throws(() => parse("  # nothing"), /native_build is empty/u);
});

void test("a wildcard in native_build does not claim unrelated files in a subfolder", () => {
  const check = (path: string) =>
    assertSelectionCoverage([], new Set(), [path], [], [], ["engine/tooling/native-build*"]);
  check("engine/tooling/native-build-notes/plan.md");
  assert.throws(() => check("engine/tooling/native-build-extra.ts"), /not covered/u);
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

const NATIVE_ENTRY = "engine/tooling/native-build.ts";
const NATIVE_WORKFLOW = ".github/workflows/native-engine.yml";

function nativeBuildList(repoRoot: string) {
  // The workflow gives the same pathspecs to `git diff`, so git decides here too.
  const listed = (...specs: string[]) =>
    execFileSync("git", ["ls-files", "-z", "--", ...specs], { cwd: repoRoot, encoding: "utf8" })
      .split("\0")
      .filter((path) => path !== "");
  const read = (path: string) => readFileSync(resolve(repoRoot, path), "utf8");
  const files = new Map(listed().map((path) => [path, () => read(path)]));
  const inputsOf = (source: string) => {
    const closure = new Set<string>();
    const snapshot = { files: new Map(files).set(NATIVE_ENTRY, () => source) };
    walkClosure(NATIVE_ENTRY, snapshot, closure);
    return closure;
  };
  const buildInputs = inputsOf(read(NATIVE_ENTRY));
  assert.ok(buildInputs.size > 1 && buildInputs.has(NATIVE_ENTRY), "the build has no inputs");
  for (const file of buildInputs) {
    if (!file.endsWith(".ts")) continue;
    for (const spec of extractRelativeImports(read(file), file)) {
      const target = posix.join(posix.dirname(file), spec);
      assert.ok(buildInputs.has(target), `${file} imports ${target}, not in the build's inputs`);
    }
  }
  const missing = (specs: readonly string[], inputs = buildInputs) => {
    const selected = new Set(listed(...specs));
    return [...inputs].filter((path) => !selected.has(path)).sort();
  };
  return { listed, read, files, inputsOf, buildInputs, missing };
}

function assertListCoversBuild(repoRoot: string): ReadonlySet<string> {
  const { listed, read, buildInputs, missing } = nativeBuildList(repoRoot);
  const specs = parseNativeBuildPaths(read(NATIVE_WORKFLOW));
  assert.deepEqual(missing(specs), []);
  assert.deepEqual(missing(specs.toReversed()), []);
  const selects = new Map(specs.map((spec) => [spec, listed(spec)]));
  let checked = 0;
  for (const input of buildInputs) {
    checked++;
    const others = specs.filter((spec) => selects.get(spec)?.includes(input) !== true);
    const gap = missing(others);
    assert.ok(gap.includes(input), `the list without ${input} must leave a gap`);
    assert.deepEqual(missing([...others, ...gap.map((path) => `:(glob)${path}`)]), []);
    assert.deepEqual(missing([...others, ...gap.map((path) => `${dirname(path)}/`)]), []);
  }
  assert.equal(checked, buildInputs.size);
  return buildInputs;
}

void test("native_build selects every file that native-build.ts imports, also from engine/src", () => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  assertListCoversBuild(repoRoot);
  const { files, inputsOf, missing } = nativeBuildList(repoRoot);
  const outside = [...files.keys()].find((path) =>
    /^engine\/src\/[^/]+(?<!\.test)\.ts$/u.test(path),
  );
  assert.ok(outside !== undefined);
  const inputs = inputsOf(`import "../src/${basename(outside)}";\n`);
  assert.ok(missing(["engine/tooling/"], inputs).includes(outside));
});

void test("native_build still covers the build after git renames one of its inputs", (t) => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const root = mkdtempSync(join(tmpdir(), "native-build-rename-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const inputs = [...nativeBuildList(repoRoot).buildInputs];
  for (const path of [...inputs, NATIVE_WORKFLOW]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join(repoRoot, path), join(root, path));
  }
  git("init", "-q");
  git("add", "-A");
  let renames = 0;
  for (const input of inputs.filter((path) => path !== NATIVE_ENTRY)) {
    renames++;
    const renamed = input.replace(/\.[^./]+$/u, "-renamed$&");
    git("mv", input, renamed);
    for (const path of git("ls-files").trim().split("\n")) {
      const text = readFileSync(join(root, path), "utf8");
      const updated = text.replaceAll(`/${basename(input)}`, `/${basename(renamed)}`);
      writeFileSync(join(root, path), updated);
    }
    const covered = assertListCoversBuild(root);
    assert.ok(covered.has(renamed) && !covered.has(input), renamed);
  }
  assert.equal(renames, nativeBuildList(repoRoot).buildInputs.size - 1);
});
