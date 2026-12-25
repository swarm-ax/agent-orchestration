import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import {
  SOURCE_HASH_INPUTS,
  computeSourceHash,
  extractRelativeImports,
  sourceInputSelectionPaths,
  type RepoSnapshot,
  type SourceHashInput,
} from "./engine-source-hash.ts";

function snapshotOf(files: Record<string, string>): RepoSnapshot {
  return {
    files: new Map(Object.entries(files).map(([path, content]) => [path, () => content])),
  };
}

function baseRepo(): Record<string, string> {
  return {
    ".nvmrc": "26.15.0\n",
    ".github/workflows/native-engine.yml": [
      "name: Native engine",
      "jobs:",
      "  build:",
      "    steps:",
      "      - uses: actions/setup-node@v7",
      "        with:",
      "          node-version-file: .nvmrc",
      "      - run: python -m pip install ziglang==0.16.0",
    ].join("\n"),
    ".github/workflows/engine-release.yml": [
      "name: Engine release",
      "jobs:",
      "  release:",
      "    steps:",
      "      - uses: actions/setup-node@v7",
      "        with:",
      "          node-version-file: .nvmrc",
      "      - run: python -m pip install ziglang==0.16.0",
    ].join("\n"),
    "engine/package.json":
      '{"name":"agent-orchestration-engine","devDependencies":{"scriptc":"0.5.2"}}\n',
    "engine/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "engine/pnpm-workspace.yaml": "engineStrict: true\n",
    "engine/tsconfig.json": '{"compilerOptions":{"strict":true}}\n',
    "engine/tooling/native-build.ts":
      'import { scratchRoot } from "./scratch-root.ts";\nexport const r = scratchRoot();\n',
    "engine/tooling/build-node-bundle.ts":
      'import { scratchRoot } from "./scratch-root.ts";\nexport const b = scratchRoot();\n',
    "engine/tooling/scratch-root.ts": 'export const scratchRoot = () => "/tmp";\n',
    "engine/tooling/cross/package.json":
      '{"devDependencies":{"@scriptc/runtime-linux-x64-gnu":"0.5.2"}}\n',
    "engine/tooling/cross/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "engine/tooling/cross/pnpm-workspace.yaml": "engineStrict: true\n",
    "engine/src/native.ts": 'import { main } from "./main.ts";\nvoid main();\n',
    "engine/src/main.ts": [
      'import { helper } from "./helper.ts";',
      "export async function main() {",
      '  const { guard } = await import("../tooling/guard/hook.ts");',
      "  return helper() + guard();",
      "}",
    ].join("\n"),
    "engine/src/helper.ts": [
      'export const tpl = (xs: string[]) => `[${xs.map((x) => `{"v":${x}}`).join(",")}]`;',
      'export { leaf } from "./leaf.ts";',
      "export const helper = () => tpl([]);",
    ].join("\n"),
    "engine/src/leaf.ts": "export const leaf = 1;\n",
    "engine/src/unused.ts": "export const unused = 1;\n",
    "engine/src/main.test.ts": 'import { main } from "./main.ts";\nvoid main;\n',
    "engine/tooling/guard/hook.ts": "export const guard = () => 1;\n",
    "engine/tooling/unrelated.ts": "export const tool = 1;\n",
    "engine/README.md": "# Engine\n",
    "skills/agent-orchestration/SKILL.md": "---\nname: agent-orchestration\n---\n",
    "changes/sample.md": "- sample\n",
  };
}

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

void test("extractRelativeImports follows static, dynamic, template, and re-exports while ignoring comments, strings, and regexes", () => {
  const source = [
    '// import { ghost } from "./ghost-line.ts";',
    '/* export { ghost2 } from "./ghost-block.ts"; */',
    "const text = \"import x from './ghost-str.ts'\";",
    'const re = /from ".\\/ghost-re.ts"/u;',
    'import { a } from "./alpha.ts";',
    'import "./side-effect.ts";',
    'const nested = `${[1].map((n) => `v:${n}`).join(",")}`;',
    'export { b } from "../beta/mod.ts";',
    'export const load = () => import("./gamma.ts");',
    "export const loadTpl = () => import(`./delta.ts`);",
    "void a; void nested; void text; void re;",
  ].join("\n");
  assert.deepEqual(extractRelativeImports(source), [
    "./alpha.ts",
    "./side-effect.ts",
    "../beta/mod.ts",
    "./gamma.ts",
    "./delta.ts",
  ]);
});

void test("F2 counterexamples: regex after ), export default regex, division after ++, and template dynamic import", () => {
  const cases: readonly [string, string][] = [
    ["regex-after-paren", 'if (s.length > 0) /"/.test(s); export { dep } from "./dep.ts";\n'],
    ["regex-after-export-default", 'export default /"/u;\nexport { dep } from "./dep.ts";\n'],
    [
      "division-after-plusplus",
      'const x = a++ / b; const s = "a/b"; import { dep } from "./dep.ts";\nvoid x; void s; void dep;\n',
    ],
    ["template-dynamic-import", "export const load = () => import(`./dep.ts`);\n"],
  ];
  for (const [label, code] of cases) {
    const repoV1 = {
      ...baseRepo(),
      "engine/src/native.ts": code,
      "engine/src/dep.ts": "export const dep = 1;\n",
    };
    const repoV2 = { ...repoV1, "engine/src/dep.ts": "export const dep = 2;\n" };
    const h1 = computeSourceHash(snapshotOf(repoV1));
    const h2 = computeSourceHash(snapshotOf(repoV2));
    assert.ok(h1.files.includes("engine/src/dep.ts"), `${label}: dep.ts missing from closure`);
    assert.notEqual(h2.hash, h1.hash, `${label}: editing dep.ts must change S`);
  }
});

void test("D1: extractRelativeImports fails closed on syntax errors while clean files parse", () => {
  const broken: readonly [string, string][] = [
    ["unclosed-paren", 'export const x = (;\nimport { dep } from "./dep.ts";\n'],
    ["unterminated-string", 'const s = "unterminated\nimport { dep } from "./dep.ts";\n'],
    [
      "bad-type-annotation",
      'function foo(a: : string) { return 1; }\nimport { dep } from "./dep.ts";\n',
    ],
  ];
  for (const [label, src] of broken) {
    const file = `engine/src/${label}.ts`;
    assert.throws(
      () => extractRelativeImports(src, file),
      (err: unknown) =>
        err instanceof Error && err.message.includes(file) && err.message.length > file.length,
      `${label}: expected parse error naming ${file}`,
    );
  }
  const repoRoot = resolve(import.meta.dirname, "../..");
  const nativeSrc = readFileSync(resolve(repoRoot, "engine/src/native.ts"), "utf8");
  assert.ok(extractRelativeImports(nativeSrc, "engine/src/native.ts").length > 0);
});

void test("computeSourceHash is deterministic across map order and LF vs CRLF", () => {
  const files = baseRepo();
  const forward = computeSourceHash(snapshotOf(files));
  assert.match(forward.hash, /^[0-9a-f]{16}$/u);
  assert.match(forward.fullHash, /^[0-9a-f]{64}$/u);
  assert.ok(forward.fullHash.startsWith(forward.hash));

  const reversedEntries = Object.entries(files).reverse();
  const reversed = computeSourceHash(snapshotOf(Object.fromEntries(reversedEntries)));
  assert.equal(reversed.fullHash, forward.fullHash);

  const crlfFiles = Object.fromEntries(
    Object.entries(files).map(([k, v]) => [k, v.replaceAll("\n", "\r\n")]),
  );
  const crlf = computeSourceHash(snapshotOf(crlfFiles));
  assert.equal(crlf.fullHash, forward.fullHash);
});

void test("editing native.ts imports, reachable files, build chain, or workflow pins changes S; revert restores S", () => {
  const original = baseRepo();
  const baseHash = computeSourceHash(snapshotOf(original));

  const editedImport = {
    ...original,
    "engine/src/native.ts":
      'import { main } from "./main.ts";\nimport "./unused.ts";\nvoid main();\n',
  };
  const editedImportHash = computeSourceHash(snapshotOf(editedImport));
  assert.notEqual(editedImportHash.hash, baseHash.hash);
  assert.ok(editedImportHash.files.includes("engine/src/unused.ts"));

  const revertedHash = computeSourceHash(
    snapshotOf({ ...editedImport, "engine/src/native.ts": original["engine/src/native.ts"] ?? "" }),
  );
  assert.equal(revertedHash.fullHash, baseHash.fullHash);

  const reachableComment = {
    ...original,
    "engine/src/leaf.ts": "// note\nexport const leaf = 1;\n",
  };
  assert.notEqual(computeSourceHash(snapshotOf(reachableComment)).hash, baseHash.hash);

  const buildChainPaths = [
    "engine/package.json",
    "engine/pnpm-lock.yaml",
    "engine/pnpm-workspace.yaml",
    "engine/tsconfig.json",
    "engine/tooling/native-build.ts",
    "engine/tooling/build-node-bundle.ts",
    "engine/tooling/scratch-root.ts",
    "engine/tooling/cross/package.json",
    "engine/tooling/cross/pnpm-lock.yaml",
    "engine/tooling/cross/pnpm-workspace.yaml",
    ".nvmrc",
  ];
  for (const path of buildChainPaths) {
    const suffix = path.endsWith(".ts") ? "// bump\n" : "# bump\n";
    const mutated = { ...original, [path]: `${original[path] ?? ""}${suffix}` };
    assert.notEqual(
      computeSourceHash(snapshotOf(mutated)).hash,
      baseHash.hash,
      `expected ${path} to change S`,
    );
  }

  const zigBump = {
    ...original,
    ".github/workflows/native-engine.yml": (
      original[".github/workflows/native-engine.yml"] ?? ""
    ).replace("ziglang==0.16.0", "ziglang==0.16.1"),
  };
  assert.notEqual(computeSourceHash(snapshotOf(zigBump)).hash, baseHash.hash);

  const releaseZigBump = {
    ...original,
    ".github/workflows/engine-release.yml": (
      original[".github/workflows/engine-release.yml"] ?? ""
    ).replace("ziglang==0.16.0", "ziglang==0.16.1"),
  };
  assert.notEqual(computeSourceHash(snapshotOf(releaseZigBump)).hash, baseHash.hash);

  const nodeFileBump = {
    ...original,
    ".github/workflows/native-engine.yml": (
      original[".github/workflows/native-engine.yml"] ?? ""
    ).replace("node-version-file: .nvmrc", "node-version-file: .node-version"),
  };
  assert.notEqual(computeSourceHash(snapshotOf(nodeFileBump)).hash, baseHash.hash);

  const nodeVersionAdded = {
    ...original,
    ".github/workflows/native-engine.yml": `${original[".github/workflows/native-engine.yml"] ?? ""}\n          node-version: "26.15.0"\n`,
  };
  assert.notEqual(computeSourceHash(snapshotOf(nodeVersionAdded)).hash, baseHash.hash);

  const withRunsOn = {
    ...original,
    ".github/workflows/native-engine.yml": [
      "name: Native engine",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-22.04",
      "    steps:",
      "      - run: python -m pip install ziglang==0.16.0",
    ].join("\n"),
    ".github/workflows/engine-release.yml": [
      "name: Engine release",
      "jobs:",
      "  release:",
      "    runs-on: ubuntu-22.04",
      "    steps:",
      "      - run: |",
      '          export ZIG_GLOBAL_CACHE_DIR="$RUNNER_TEMP/zig-global"',
      '          node tooling/native-build.ts linux-x64-gnu "$ASSETS/agent-orchestration-linux-x64-gnu" \\',
      '            --coverage-out "$coverage"',
      "          for target in linux-x64-musl linux-arm64-gnu linux-arm64-musl darwin-arm64; do",
      '            node tooling/native-build.ts "$target" "$ASSETS/agent-orchestration-$target" \\',
      '              --skip-coverage "$coverage"',
      "          done",
    ].join("\n"),
  };
  const runsOnBase = computeSourceHash(snapshotOf(withRunsOn));
  assert.notEqual(
    computeSourceHash(
      snapshotOf({
        ...withRunsOn,
        ".github/workflows/native-engine.yml": withRunsOn[
          ".github/workflows/native-engine.yml"
        ].replace("ubuntu-22.04", "ubuntu-24.04"),
      }),
    ).hash,
    runsOnBase.hash,
  );
  assert.notEqual(
    computeSourceHash(
      snapshotOf({
        ...withRunsOn,
        ".github/workflows/engine-release.yml": withRunsOn[
          ".github/workflows/engine-release.yml"
        ].replace(
          "linux-x64-musl linux-arm64-gnu linux-arm64-musl darwin-arm64",
          "linux-x64-musl darwin-arm64",
        ),
      }),
    ).hash,
    runsOnBase.hash,
  );
  assert.notEqual(
    computeSourceHash(
      snapshotOf({
        ...withRunsOn,
        ".github/workflows/engine-release.yml": withRunsOn[
          ".github/workflows/engine-release.yml"
        ].replace('--coverage-out "$coverage"', '--coverage-out "$coverage" --extra-host-flag'),
      }),
    ).hash,
    runsOnBase.hash,
    "continuation line of first native-build.ts invocation must change S",
  );
  assert.notEqual(
    computeSourceHash(
      snapshotOf({
        ...withRunsOn,
        ".github/workflows/engine-release.yml": withRunsOn[
          ".github/workflows/engine-release.yml"
        ].replace('--skip-coverage "$coverage"', '--skip-coverage "$coverage" --extra-cross-flag'),
      }),
    ).hash,
    runsOnBase.hash,
    "continuation line of second native-build.ts invocation must change S",
  );
  assert.notEqual(
    computeSourceHash(
      snapshotOf({
        ...withRunsOn,
        ".github/workflows/engine-release.yml": `${withRunsOn[".github/workflows/engine-release.yml"]}\n          export CFLAGS="-O2"\n`,
      }),
    ).hash,
    runsOnBase.hash,
  );

  for (const dynamicPin of ["ziglang==$ZIG_VERSION", "ziglang==${{ env.ZIG }}"]) {
    assert.throws(
      () =>
        computeSourceHash(
          snapshotOf({
            ...original,
            ".github/workflows/native-engine.yml": (
              original[".github/workflows/native-engine.yml"] ?? ""
            ).replace("ziglang==0.16.0", dynamicPin),
          }),
        ),
      /dynamic ziglang pin/u,
    );
  }
});

void test("tests, docs, unreachable code, and unrelated workflow edits do not change S", () => {
  const original = baseRepo();
  const baseHash = computeSourceHash(snapshotOf(original));

  const renamedTest = { ...original };
  delete renamedTest["engine/src/main.test.ts"];
  renamedTest["engine/src/main-renamed.test.ts"] = "export const t = 2;\n";
  assert.equal(computeSourceHash(snapshotOf(renamedTest)).fullHash, baseHash.fullHash);

  const nonBinaryEdits: Record<string, string> = {
    ...original,
    "engine/src/unused.ts": "export const unused = 999;\n",
    "engine/tooling/unrelated.ts": "export const tool = 999;\n",
    "engine/tooling/cross/check.test.ts": "export const t = 1;\n",
    "engine/tooling/cross/node_modules/pkg/index.js": "export const dep = 1;\n",
    "engine/README.md": "# Updated docs\n",
    "skills/agent-orchestration/SKILL.md": "---\nname: agent-orchestration\n---\nupdated\n",
    "changes/sample.md": "- updated fragment\n",
    ".github/workflows/native-engine.yml": `${original[".github/workflows/native-engine.yml"] ?? ""}\n# comment ziglang==9.9.9\n      - run: echo ok\n`,
  };
  assert.equal(computeSourceHash(snapshotOf(nonBinaryEdits)).fullHash, baseHash.fullHash);
});

void test("input table extends to a future bundle input with one row", () => {
  const original = {
    ...baseRepo(),
    "engine/tooling/bundle.config.ts": "export default { minify: false };\n",
  };
  const extendedInputs: readonly SourceHashInput[] = [
    ...SOURCE_HASH_INPUTS,
    { kind: "file", path: "engine/tooling/bundle.config.ts" },
  ];
  const before = computeSourceHash(snapshotOf(original), extendedInputs);
  const after = computeSourceHash(
    snapshotOf({
      ...original,
      "engine/tooling/bundle.config.ts": "export default { minify: true };\n",
    }),
    extendedInputs,
  );
  assert.notEqual(after.hash, before.hash);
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

  for (const path of expandedSPaths) {
    assert.ok(
      matchesSelection(path, tsSpecs),
      `S input path ${path} is missing from ts-selection in ${tsFile}`,
    );
    assert.ok(
      matchesSelection(path, nativeSpecs),
      `S input path ${path} is missing from native-selection in ${nativeFile}`,
    );
    if (!path.startsWith("engine/src/") && !path.startsWith("engine/tooling/guard/")) {
      assert.ok(
        matchesSelection(path, nativeBuildSpecs),
        `S build-chain input path ${path} is missing from native_build in ${nativeFile}`,
      );
    }
  }

  const nonBinaryNativeBuildAllowlist = new Set([
    "scripts/worktree-setup.sh",
    "tools/validation_key.py",
  ]);
  for (const path of tracked) {
    if (
      !matchesSelection(path, nativeBuildSpecs) ||
      /\.test\.[^/]+$/u.test(path) ||
      nonBinaryNativeBuildAllowlist.has(path)
    ) {
      continue;
    }
    assert.ok(
      coveredByS.has(path),
      `workflow selection path ${path} from ${nativeFile} (native_build) is not covered by SOURCE_HASH_INPUTS in engine/tooling/engine-source-hash.ts`,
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
        `workflow selection path ${spec} from ${workflowFile} is not covered by SOURCE_HASH_INPUTS in engine/tooling/engine-source-hash.ts`,
      );
    }
  }
});
