import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import test from "node:test";

import { rolldown } from "rolldown";

import {
  SOURCE_HASH_INPUTS,
  computeSourceHash,
  sourceInputSelectionPaths,
  walkClosure,
  type RepoSnapshot,
  type SourceHashInput,
} from "./engine-source-hash.ts";
import { scratchRoot } from "./scratch-root.ts";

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
  const specs: string[] = [];
  for (const rawLine of (match[1] ?? "").split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const quoted = /^'([^']+)'$/u.exec(line);
    if (quoted === null) throw new Error(`Unsupported native_build line: ${line}`);
    const entry = quoted[1] ?? "";
    const valid = /^:\(glob\)[\w./*-]+$/u.test(entry) || /^[\w./*-]+$/u.test(entry);
    if (!valid) throw new Error(`Unsupported native_build pathspec: ${line}`);
    specs.push(entry);
  }
  assert.ok(specs.length > 0, "native_build=(...) array must not be empty");
  return specs;
}

function gitSelectPaths(repoRoot: string, specs: readonly string[]): Set<string> {
  const stdout = execFileSync("git", ["ls-files", "-z", "--", ...specs], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return new Set(stdout.split("\0").filter((p) => p !== ""));
}

async function moduleGraph(
  repoRoot: string,
  entry: string,
): Promise<ReadonlyMap<string, readonly string[]>> {
  const graph = new Map<string, readonly string[]>();
  const bundle = await rolldown({
    input: entry,
    cwd: repoRoot,
    platform: "node",
    external: (id) => !id.startsWith(".") && !isAbsolute(id) && id !== entry,
    plugins: [
      {
        name: "ao-module-graph",
        moduleParsed(info) {
          const imports = [...info.importedIds, ...info.dynamicallyImportedIds].filter((id) =>
            isAbsolute(id),
          );
          graph.set(relative(repoRoot, info.id), [
            ...new Set(imports.map((id) => relative(repoRoot, id))),
          ]);
        },
      },
    ],
  });
  try {
    await bundle.generate({ format: "esm", codeSplitting: false });
  } finally {
    await bundle.close();
  }
  assert.ok(graph.has(entry), `rolldown module graph missing entry ${entry}`);
  return graph;
}

function assertClosureCoversGraph(
  closure: ReadonlySet<string>,
  graph: ReadonlyMap<string, readonly string[]>,
): void {
  for (const [importer, imports] of graph) {
    for (const imported of imports) {
      assert.ok(
        closure.has(imported),
        `walkClosure missed import ${imported} of ${importer} reported by rolldown`,
      );
    }
  }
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

// TypeScript checks cover every source hash input. Native checks cover candidate build inputs.
// native_build is narrower on pull_request because merge_group runs engine/src/
// and engine/tooling/guard/, and allows non-binary setup/validation files.
function assertSelectionCoverage(
  expandedSPaths: readonly string[],
  coveredByS: ReadonlySet<string>,
  tracked: readonly string[],
  tsSpecs: readonly string[],
  nativeSpecs: readonly string[],
  nativeBuildSpecs: readonly string[],
  nativeBuildClosure: ReadonlySet<string>,
  nativeBuildSelected: ReadonlySet<string>,
): void {
  const tsFile = ".github/workflows/typescript.yml";
  const nativeFile = ".github/workflows/native-engine.yml";
  for (const path of expandedSPaths) {
    assert.ok(
      matchesSelection(path, tsSpecs),
      `S input ${path} missing from ts-selection (${tsFile})`,
    );
    // Publication builds run in their own workflow after the merge.
    if (path === ".github/workflows/engine-publish.yml") continue;
    assert.ok(
      matchesSelection(path, nativeSpecs),
      `S input ${path} missing from native-selection (${nativeFile})`,
    );
    if (
      !path.endsWith("/") &&
      !path.startsWith("engine/src/") &&
      !path.startsWith("engine/tooling/guard/")
    ) {
      assert.ok(
        nativeBuildSelected.has(path),
        `S build-chain input ${path} missing from native_build (${nativeFile})`,
      );
    }
  }
  for (const path of nativeBuildClosure) {
    assert.ok(
      nativeBuildSelected.has(path),
      `native-build closure input ${path} missing from native_build (${nativeFile})`,
    );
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

function syntheticSelected(tracked: readonly string[], specs: readonly string[]): Set<string> {
  return new Set(tracked.filter((p) => matchesSelection(p, specs)));
}

void test("selection coverage fails when an S input is missing from ts-selection, native-selection, or native_build", () => {
  const sInputs = [
    ".nvmrc",
    "engine/src/native.ts",
    "engine/src/lifecycle-supervisor.ts",
    "engine/tooling/build-node-bundle.ts",
    "engine/tooling/native-build.ts",
    "engine/tooling/scratch-root.ts",
    "engine/tooling/cross/",
    "engine/tooling/cross/package.json",
    "engine/tooling/guard/hook.ts",
    ".github/workflows/engine-release.yml",
  ];
  const covered = new Set(sInputs);
  const closure = new Set([
    "engine/tooling/native-build.ts",
    "engine/tooling/scratch-root.ts",
    "engine/src/lifecycle-supervisor.ts",
  ]);
  const fullSpecs = [
    ".nvmrc",
    "engine/src/",
    "engine/tooling/build-node-bundle.ts",
    "engine/tooling/native-build*",
    "engine/tooling/scratch-root.ts",
    "engine/tooling/cross/",
    "engine/tooling/guard/",
    ".github/workflows/engine-release.yml",
  ];
  const buildSpecs = [
    ".nvmrc",
    "engine/src/lifecycle-supervisor.ts",
    "engine/tooling/build-node-bundle.ts",
    "engine/tooling/native-build*",
    "engine/tooling/scratch-root.ts",
    "engine/tooling/cross/",
    ".github/workflows/engine-release.yml",
  ];
  const selected = syntheticSelected(sInputs, buildSpecs);
  const check = (
    overrides: Partial<{
      tracked: readonly string[];
      ts: readonly string[];
      native: readonly string[];
      build: readonly string[];
      buildSelected: ReadonlySet<string>;
    }> = {},
  ) =>
    assertSelectionCoverage(
      sInputs,
      covered,
      overrides.tracked ?? sInputs,
      overrides.ts ?? fullSpecs,
      overrides.native ?? fullSpecs,
      overrides.build ?? buildSpecs,
      closure,
      overrides.buildSelected ?? selected,
    );

  check();
  check({ tracked: [...sInputs, "engine/tooling/native-build-notes/readme.md"] });
  assert.throws(
    () => check({ tracked: [...sInputs, "engine/tooling/native-build-extra.ts"] }),
    /native_build path engine\/tooling\/native-build-extra\.ts .* not covered by SOURCE_HASH_INPUTS/u,
  );
  for (const drop of [
    ".nvmrc",
    "engine/tooling/scratch-root.ts",
    "engine/tooling/cross/",
    "engine/src/",
    "engine/tooling/guard/",
  ]) {
    const shrunk = fullSpecs.filter((s) => s !== drop);
    assert.throws(() => check({ ts: shrunk }), /missing from ts-selection/u);
    assert.throws(() => check({ native: shrunk }), /missing from native-selection/u);
  }
  for (const drop of [
    "engine/tooling/build-node-bundle.ts",
    "engine/src/lifecycle-supervisor.ts",
  ]) {
    const shrunk = buildSpecs.filter((s) => s !== drop);
    assert.throws(
      () => check({ build: shrunk, buildSelected: syntheticSelected(sInputs, shrunk) }),
      /missing from native_build/u,
    );
  }
  const extraBuildPath = "engine/tooling/extra-build.ts";
  const withExtra = [...buildSpecs, extraBuildPath];
  assert.throws(
    () =>
      check({
        tracked: [...sInputs, extraBuildPath],
        build: withExtra,
        buildSelected: syntheticSelected([...sInputs, extraBuildPath], withExtra),
      }),
    /native_build path engine\/tooling\/extra-build\.ts .* not covered by SOURCE_HASH_INPUTS/u,
  );
  const extraWorkflow = ".github/workflows/other.yml";
  assert.throws(
    () => check({ ts: [...fullSpecs, extraWorkflow] }),
    /workflow path \.github\/workflows\/other\.yml .* not covered by SOURCE_HASH_INPUTS/u,
  );
  assert.throws(
    () => check({ native: [...fullSpecs, extraWorkflow] }),
    /workflow path \.github\/workflows\/other\.yml .* not covered by SOURCE_HASH_INPUTS/u,
  );
});

void test("parseNativeBuildPaths rejects double-quoted, exclude, magic, and unquoted entries", () => {
  const wrap = (body: string) => `native_build=(\n${body}\n            )\n`;
  assert.deepEqual(
    parseNativeBuildPaths(
      wrap(
        "              # comment\n\n              'engine/package.json'\n              ':(glob)engine/**/pnpm-lock.yaml'",
      ),
    ),
    ["engine/package.json", ":(glob)engine/**/pnpm-lock.yaml"],
  );
  for (const bad of [
    '":(exclude)engine/src/lifecycle-supervisor.ts"',
    "':(exclude)engine/src/lifecycle-supervisor.ts'",
    "':!engine/tooling/scratch-root.ts'",
    "':^engine/tooling/scratch-root.ts'",
    "engine/tooling/scratch-root.ts",
  ]) {
    assert.throws(
      () =>
        parseNativeBuildPaths(wrap(`              'engine/package.json'\n              ${bad}`)),
      (error: unknown) => error instanceof Error && error.message.includes(bad),
      bad,
    );
  }
});

void test("ts-selection and native-selection cover source hash inputs used by candidate builds", async () => {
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

  const nativeBuildEntry = "engine/tooling/native-build.ts";
  const nativeBuildClosure = new Set<string>();
  walkClosure(nativeBuildEntry, realSnapshot, nativeBuildClosure);
  const graph = await moduleGraph(repoRoot, nativeBuildEntry);
  const directImports = graph.get(nativeBuildEntry) ?? [];
  assert.ok(directImports.length > 0, "native-build.ts must have direct local imports");
  assert.ok(nativeBuildClosure.has(nativeBuildEntry));
  assertClosureCoversGraph(nativeBuildClosure, graph);
  for (const omitted of new Set([...graph.values()].flat())) {
    const incomplete = new Set(nativeBuildClosure);
    incomplete.delete(omitted);
    assert.throws(
      () => assertClosureCoversGraph(incomplete, graph),
      (error: unknown) =>
        error instanceof Error && error.message.includes(`missed import ${omitted} of `),
    );
  }

  const tsFile = ".github/workflows/typescript.yml";
  const nativeFile = ".github/workflows/native-engine.yml";
  const tsSpecs = parseSelectionPaths(readFileSync(resolve(repoRoot, tsFile), "utf8"), tsFile);
  const nativeText = readFileSync(resolve(repoRoot, nativeFile), "utf8");
  const nativeSpecs = parseSelectionPaths(nativeText, nativeFile);
  const nativeBuildSpecs = parseNativeBuildPaths(nativeText);
  const nativeBuildSelected = gitSelectPaths(repoRoot, nativeBuildSpecs);
  assertSelectionCoverage(
    expandedSPaths,
    coveredByS,
    tracked,
    tsSpecs,
    nativeSpecs,
    nativeBuildSpecs,
    nativeBuildClosure,
    nativeBuildSelected,
  );

  for (const drop of ["engine/src/lifecycle-supervisor.ts", "engine/tooling/scratch-root.ts"]) {
    const shrunk = nativeBuildSpecs.filter((spec) => spec !== drop);
    assert.throws(
      () =>
        assertSelectionCoverage(
          expandedSPaths,
          coveredByS,
          tracked,
          tsSpecs,
          nativeSpecs,
          shrunk,
          nativeBuildClosure,
          gitSelectPaths(repoRoot, shrunk),
        ),
      /missing from native_build/u,
    );
  }

  const extraSrc = "engine/src/unlisted-build-helper.ts";
  const syntheticFiles = new Map(realSnapshot.files);
  syntheticFiles.set(extraSrc, () => "export const value = 1;\n");
  const origNativeBuild = realSnapshot.files.get(nativeBuildEntry)?.() ?? "";
  syntheticFiles.set(
    nativeBuildEntry,
    () => `import "../src/unlisted-build-helper.ts";\n${origNativeBuild}`,
  );
  const syntheticClosure = new Set<string>();
  walkClosure(nativeBuildEntry, { files: syntheticFiles }, syntheticClosure);
  assert.ok(syntheticClosure.has(extraSrc));
  assert.throws(
    () =>
      assertSelectionCoverage(
        expandedSPaths,
        coveredByS,
        tracked,
        tsSpecs,
        nativeSpecs,
        nativeBuildSpecs,
        syntheticClosure,
        nativeBuildSelected,
      ),
    /native-build closure input engine\/src\/unlisted-build-helper\.ts missing from native_build/u,
  );
});

void test("rolldown module graph reports static, re-exported, side-effect, and dynamic imports", async (t) => {
  const root = mkdtempSync(join(scratchRoot(), "module-graph-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (name: string, text: string) => writeFileSync(join(root, name), text);
  write(
    "entry.ts",
    [
      'import "node:fs";',
      'import "some-package";',
      'import { unused } from "./static.ts";',
      'import type { T } from "./types.ts";',
      'import "./effect.ts";',
      'export { again } from "./reexport.ts";',
      'export const lazy = (): Promise<T> => import("./dynamic.ts");',
    ].join("\n"),
  );
  write("tsconfig.json", '{ "compilerOptions": { "verbatimModuleSyntax": true } }\n');
  write("static.ts", 'export { unused } from "./nested.ts";\n');
  write("nested.ts", "export const unused = 1;\n");
  write("effect.ts", "export {};\n");
  write("reexport.ts", "export const again = 1;\n");
  write("dynamic.ts", "export const value = 1;\n");
  const graph = await moduleGraph(root, "entry.ts");
  assert.deepEqual([...(graph.get("entry.ts") ?? [])].sort(), [
    "dynamic.ts",
    "effect.ts",
    "reexport.ts",
    "static.ts",
  ]);
  assert.deepEqual(graph.get("static.ts"), ["nested.ts"]);
  rmSync(join(root, "nested.ts"));
  await assert.rejects(moduleGraph(root, "entry.ts"), /nested\.ts/u);
});

void test("git mv of real native-build closure inputs is caught by walkClosure and git pathspecs", (t) => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const nativeText = readFileSync(resolve(repoRoot, ".github/workflows/native-engine.yml"), "utf8");
  const nativeBuildSpecs = parseNativeBuildPaths(nativeText);
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" })
    .split("\0")
    .filter((p) => p !== "");
  const realSnapshot: RepoSnapshot = {
    files: new Map(tracked.map((p) => [p, () => readFileSync(resolve(repoRoot, p), "utf8")])),
  };
  const baseClosure = new Set<string>();
  walkClosure("engine/tooling/native-build.ts", realSnapshot, baseClosure);

  for (const [oldPath, newPath, importer, fromSpec, toSpec] of [
    [
      "engine/src/lifecycle-supervisor.ts",
      "engine/src/lifecycle-supervisor-moved.ts",
      "engine/tooling/local-priority.ts",
      "../src/lifecycle-supervisor.ts",
      "../src/lifecycle-supervisor-moved.ts",
    ],
    [
      "engine/tooling/scratch-place.ts",
      "engine/tooling/scratch-place-moved.ts",
      "engine/tooling/scratch-dir.ts",
      "./scratch-place.ts",
      "./scratch-place-moved.ts",
    ],
  ] as const) {
    const tmp = mkdtempSync(join(scratchRoot(), "native-build-mv-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: tmp,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: tmp },
      });
    git("init", "-q");
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.test");
    for (const rel of baseClosure) {
      const dst = join(tmp, rel);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(resolve(repoRoot, rel), dst);
    }
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("mv", oldPath, newPath);
    const importerPath = join(tmp, importer);
    writeFileSync(importerPath, readFileSync(importerPath, "utf8").replace(fromSpec, toSpec));
    const movedTracked = git("ls-files", "-z")
      .split("\0")
      .filter((p) => p !== "");
    const movedSnapshot: RepoSnapshot = {
      files: new Map(movedTracked.map((p) => [p, () => readFileSync(join(tmp, p), "utf8")])),
    };
    const movedClosure = new Set<string>();
    walkClosure("engine/tooling/native-build.ts", movedSnapshot, movedClosure);
    assert.ok(movedClosure.has(newPath), `walkClosure must reach ${newPath}`);
    const selected = gitSelectPaths(tmp, nativeBuildSpecs);
    assert.equal(selected.has(newPath), false, `git must not select moved ${newPath}`);
    assert.throws(
      () =>
        assertSelectionCoverage(
          [],
          new Set(movedClosure),
          movedTracked,
          [],
          [],
          nativeBuildSpecs,
          movedClosure,
          selected,
        ),
      new RegExp(
        `native-build closure input ${newPath.replaceAll(".", "\\.")} missing from native_build`,
        "u",
      ),
    );
  }
});
