import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import test from "node:test";

import {
  SOURCE_HASH_INPUTS,
  computeSourceHash,
  extractRelativeImports,
  type RepoSnapshot,
} from "../engine-source-hash.ts";
import { isGlobalInput, selectProcessTests } from "../select-process-tests.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ENGINE_ROOT = join(REPO_ROOT, "engine");

function closureOf(entry: string): string[] {
  const start = entry.startsWith("engine/") ? entry.slice("engine/".length) : entry;
  const seen = new Set<string>([start]);
  const queue = [start];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined) continue;
    const source = readFileSync(join(ENGINE_ROOT, current), "utf8");
    for (const spec of extractRelativeImports(source, current)) {
      const target = posix.normalize(posix.join(posix.dirname(current), spec));
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return [...seen].sort().map((rel) => `engine/${rel}`);
}

function parseSelectionPaths(workflowText: string, workflowFile: string): string[] {
  const marker = 'if git diff --quiet --no-renames "$CANDIDATE_BASE" HEAD -- \\\n';
  const parts = workflowText.split(marker);
  assert.equal(parts.length, 2, `expected single selection git diff block in ${workflowFile}`);
  const specs: string[] = [];
  for (const line of (parts[1] ?? "").split("\n")) {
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
        .replaceAll(/\*\*\/|\*/gu, (token) => (token === "**/" ? "(?:.*/)?" : "[^/]*"));
      return new RegExp(`^${pattern}$`, "u").test(normalized);
    }
    if (spec.endsWith("/")) {
      const prefix = spec.slice(0, -1);
      return normalized === prefix || normalized.startsWith(`${prefix}/`);
    }
    if (spec.includes("*")) {
      const pattern = spec.replaceAll(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*");
      return new RegExp(`^${pattern}$`, "u").test(normalized);
    }
    return normalized === spec;
  });
}

function buildSnapshot(): RepoSnapshot {
  const files = new Map<string, () => string>();
  const add = (repoRel: string) => {
    files.set(repoRel, () => readFileSync(join(REPO_ROOT, repoRel), "utf8"));
  };
  for (const entry of globSync("**/*", {
    cwd: ENGINE_ROOT,
    exclude: ["**/node_modules/**"],
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const dir = entry.parentPath
      .slice(ENGINE_ROOT.length)
      .replaceAll("\\", "/")
      .replace(/^\//u, "");
    add(dir === "" ? `engine/${entry.name}` : `engine/${dir}/${entry.name}`);
  }
  for (const extra of [
    ".nvmrc",
    ".github/workflows/native-engine.yml",
    ".github/workflows/engine-release.yml",
  ])
    add(extra);
  return { files };
}

void test("matchesSelection matches nested paths like git pathspec while :(glob) stops at slash", () => {
  assert.equal(
    matchesSelection("engine/tooling/native-build/index.ts", ["engine/tooling/native-build*"]),
    true,
  );
  assert.equal(
    matchesSelection("engine/tooling/native-build/sub/a.ts", ["engine/tooling/native-build*"]),
    true,
  );
  assert.equal(
    matchesSelection("engine/tooling/other.ts", ["engine/tooling/native-build*"]),
    false,
  );
  assert.equal(
    matchesSelection("engine/a/b/pnpm-lock.yaml", [":(glob)engine/**/pnpm-lock.yaml"]),
    true,
  );
  assert.equal(matchesSelection("engine/a/b/c.txt", [":(glob)engine/*.txt"]), false);
});

void test("tooling entry closures stay covered by native_build, SOURCE_HASH_INPUTS, and GLOBAL_INPUT_FILES", () => {
  const nativeBuildClosure = closureOf("engine/tooling/native-build.ts");
  const runTestsClosure = closureOf("engine/tooling/run-tests.ts");
  const fastGatesClosure = closureOf("engine/tooling/fast-gates.ts");
  const runToolClosure = closureOf("engine/tooling/run-tool.ts");

  for (const [label, closure] of [
    ["native-build.ts", nativeBuildClosure],
    ["run-tests.ts", runTestsClosure],
    ["fast-gates.ts", fastGatesClosure],
    ["run-tool.ts", runToolClosure],
  ] as const) {
    assert.ok(
      closure.includes("engine/src/lifecycle-supervisor.ts"),
      `${label} closure must include engine/src/lifecycle-supervisor.ts`,
    );
  }

  const nativeWorkflow = readFileSync(
    join(REPO_ROOT, ".github/workflows/native-engine.yml"),
    "utf8",
  );
  const tsWorkflow = readFileSync(join(REPO_ROOT, ".github/workflows/typescript.yml"), "utf8");
  const nativeBuildSpecs = parseNativeBuildPaths(nativeWorkflow);
  const nativeSelectionSpecs = parseSelectionPaths(
    nativeWorkflow,
    ".github/workflows/native-engine.yml",
  );
  const tsSelectionSpecs = parseSelectionPaths(tsWorkflow, ".github/workflows/typescript.yml");
  const sFiles = new Set(computeSourceHash(buildSnapshot(), SOURCE_HASH_INPUTS).files);

  for (const path of nativeBuildClosure) {
    assert.ok(
      matchesSelection(path, nativeBuildSpecs),
      `native-build closure file ${path} missing from native_build in .github/workflows/native-engine.yml`,
    );
    assert.ok(
      sFiles.has(path),
      `native-build closure file ${path} missing from SOURCE_HASH_INPUTS`,
    );
    assert.ok(
      matchesSelection(path, nativeSelectionSpecs),
      `native-build closure file ${path} missing from native-selection`,
    );
    assert.ok(
      matchesSelection(path, tsSelectionSpecs),
      `native-build closure file ${path} missing from ts-selection`,
    );
  }

  const fullRef = selectProcessTests({ event: "merge_group", repoRoot: REPO_ROOT });
  assert.equal(fullRef.full, true);
  assert.ok(fullRef.files.includes("src/dispatcher.process.test.ts"));

  const runnerClosure = [
    ...new Set([...runTestsClosure, ...fastGatesClosure, ...runToolClosure]),
  ].sort();
  for (const repoPath of runnerClosure) {
    assert.equal(
      isGlobalInput(repoPath),
      true,
      `${repoPath} is in the runner/gate tooling closure and must be in GLOBAL_INPUT_FILES`,
    );
    const result = selectProcessTests({
      event: "pull_request",
      changedPaths: [repoPath],
      repoRoot: REPO_ROOT,
    });
    assert.equal(result.full, true, repoPath);
    assert.equal(result.files.length, fullRef.files.length, repoPath);
    assert.ok(result.files.includes("src/dispatcher.process.test.ts"), repoPath);
  }

  const unitShardsText = readFileSync(join(REPO_ROOT, "tools/unit_shards.py"), "utf8");
  const allClosure = [...new Set([...nativeBuildClosure, ...runnerClosure])].sort();
  for (const repoPath of allClosure) {
    const engineRel = repoPath.slice("engine/".length);
    const stem = engineRel.replace(/^(?:src|tooling)\//u, "").replace(/\.ts$/u, "");
    assert.ok(
      unitShardsText.includes(`"${engineRel}"`) || unitShardsText.includes(`"${stem}"`),
      `${repoPath} is in the tooling closure and must be classified in tools/unit_shards.py`,
    );
  }
  assert.ok(
    unitShardsText.includes('"tooling/tests/"'),
    "tools/unit_shards.py must classify engine/tooling/tests/ for new tooling tests",
  );
});
