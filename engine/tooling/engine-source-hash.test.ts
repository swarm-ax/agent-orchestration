import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import {
  RELEASE_PINS,
  SOURCE_HASH_INPUTS,
  computeSourceHash,
  extractRelativeImports,
  extractWorkflowPins,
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

void test("RELEASE_PINS extracts build-node-bundle.ts command with flags and continuations", () => {
  const rel = ".github/workflows/engine-release.yml";
  const single = {
    ...baseRepo(),
    [rel]: [
      "name: Engine release",
      "jobs:",
      "  release:",
      "    runs-on: ubuntu-22.04",
      "    steps:",
      "      - run: |",
      '          mkdir -p "$ASSETS"',
      '          node tooling/build-node-bundle.ts "$ASSETS/agent-orchestration-node.mjs"',
    ].join("\n"),
  };
  const singleHash = computeSourceHash(snapshotOf(single)).hash;
  assert.notEqual(
    computeSourceHash(
      snapshotOf({
        ...single,
        [rel]: single[rel].replace("agent-orchestration-node.mjs", "other-bundle.mjs"),
      }),
    ).hash,
    singleHash,
    "single-line bundle output path must change S",
  );
  assert.equal(
    computeSourceHash(
      snapshotOf({
        ...single,
        [rel]: `${single[rel].replace('mkdir -p "$ASSETS"', 'mkdir -p "$ASSETS/sub"')}\n          echo ok\n# node tooling/build-node-bundle.ts --commented\n`,
      }),
    ).hash,
    singleHash,
    "unrelated lines must not change S",
  );

  const multiline = {
    ...baseRepo(),
    [rel]: [
      "name: Engine release",
      "jobs:",
      "  release:",
      "    runs-on: ubuntu-22.04",
      "    steps:",
      "      - run: |",
      '          mkdir -p "$ASSETS"',
      '          node tooling/build-node-bundle.ts "$ASSETS/agent-orchestration-node.mjs" \\',
      "            --minify",
    ].join("\n"),
  };
  const multiHash = computeSourceHash(snapshotOf(multiline)).hash;
  const changed = [
    ['"$ASSETS/agent-orchestration-node.mjs"', '"$ASSETS/other-bundle.mjs"', "output path"],
    [
      '"$ASSETS/agent-orchestration-node.mjs" \\',
      '"$ASSETS/agent-orchestration-node.mjs" --inline \\',
      "inline flag",
    ],
    ["--minify", "--sourcemap", "continuation flag"],
  ] as const;
  for (const [from, to, label] of changed) {
    assert.notEqual(
      computeSourceHash(snapshotOf({ ...multiline, [rel]: multiline[rel].replace(from, to) })).hash,
      multiHash,
      `multiline bundle ${label} must change S`,
    );
  }
  assert.equal(
    computeSourceHash(
      snapshotOf({
        ...multiline,
        [rel]: `${multiline[rel]}\n          echo ok\n# node tooling/build-node-bundle.ts --commented\n`,
      }),
    ).hash,
    multiHash,
    "unrelated lines around multiline bundle command must not change S",
  );
});

void test("RELEASE_PINS tracks build-node-bundle.ts regardless of command prefix or preceding continuation", () => {
  const rel = ".github/workflows/engine-release.yml";
  const wrap = (cmd: string) => ({
    ...baseRepo(),
    [rel]: [
      "name: Engine release",
      "jobs:",
      "  release:",
      "    runs-on: ubuntu-22.04",
      "    steps:",
      "      - run: |",
      cmd,
    ].join("\n"),
  });
  const variants: readonly [string, string][] = [
    [
      "X1 chained mkdir",
      '          mkdir -p "$ASSETS" && node tooling/build-node-bundle.ts "$ASSETS/agent-orchestration-node.mjs"',
    ],
    [
      "X2 pnpm exec",
      '          pnpm exec node tooling/build-node-bundle.ts "$ASSETS/agent-orchestration-node.mjs"',
    ],
    [
      "cd engine",
      '          cd engine && node tooling/build-node-bundle.ts "$ASSETS/agent-orchestration-node.mjs"',
    ],
    [
      "dot-slash tooling",
      '          node ./tooling/build-node-bundle.ts "$ASSETS/agent-orchestration-node.mjs"',
    ],
    [
      "node flag",
      '          node --no-warnings tooling/build-node-bundle.ts "$ASSETS/agent-orchestration-node.mjs"',
    ],
    [
      "env prefix and engine path",
      '          NODE_ENV=production node engine/tooling/build-node-bundle.ts "$ASSETS/agent-orchestration-node.mjs"',
    ],
    [
      "continuation before and after",
      '          mkdir -p "$ASSETS" && \\\n            node tooling/build-node-bundle.ts "$ASSETS/agent-orchestration-node.mjs" \\\n            --minify',
    ],
  ];
  for (const [label, cmd] of variants) {
    const base = wrap(cmd);
    const baseHash = computeSourceHash(snapshotOf(base)).hash;
    const mutated = wrap(cmd.replace("agent-orchestration-node.mjs", "other-bundle.mjs"));
    assert.notEqual(
      computeSourceHash(snapshotOf(mutated)).hash,
      baseHash,
      `${label}: changing bundle output must change S`,
    );
  }
  const withLookalike = wrap(
    '          node tooling/build-node-bundle.ts "$ASSETS/agent-orchestration-node.mjs"',
  );
  const lookalikeHash = computeSourceHash(snapshotOf(withLookalike)).hash;
  assert.equal(
    computeSourceHash(
      snapshotOf({
        ...withLookalike,
        [rel]: `${withLookalike[rel]}\n          echo build-node-bundle.ts.bak\n`,
      }),
    ).hash,
    lookalikeHash,
    "lookalike filename must not match build-node-bundle-cmd",
  );
});

function assertReleaseCmdPins(rel: string, releaseText: string): void {
  const cmdPins = extractWorkflowPins(rel, releaseText, RELEASE_PINS)
    .map((entry) => entry.split("\0"))
    .filter((parts) => (parts[2] ?? "").endsWith("-cmd"));
  assert.ok(cmdPins.length >= 2, "expected native-build-cmd and build-node-bundle-cmd rules");
  for (const [, , name = "", value = ""] of cmdPins) {
    assert.ok(value.length > 0, `expected non-empty ${name} pin in ${rel}`);
    if (name === "build-node-bundle-cmd") {
      assert.match(value, /build-node-bundle\.ts\s+\S/u, `expected ${name} argument in ${rel}`);
    }
  }
}

void test("real engine-release.yml yields non-empty values for every RELEASE_PINS command rule", () => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const rel = ".github/workflows/engine-release.yml";
  assertReleaseCmdPins(rel, readFileSync(resolve(repoRoot, rel), "utf8"));
});

void test("engine-publish.yml build pins contribute to source_hash", () => {
  const path = ".github/workflows/engine-publish.yml";
  const workflow = readFileSync(resolve(import.meta.dirname, "../..", path), "utf8");
  assertReleaseCmdPins(path, workflow);
  const zigBump = workflow.replace(/\bziglang==[^\s]+/u, "ziglang==different-version");
  const sourceHash = computeSourceHash(snapshotOf({ [path]: workflow })).fullHash;
  assert.notEqual(computeSourceHash(snapshotOf({ [path]: zigBump })).fullHash, sourceHash);
  const renamed = workflow.replace("name: Publish verified engine", "name: Verify engine");
  assert.equal(computeSourceHash(snapshotOf({ [path]: renamed })).fullHash, sourceHash);
});

void test("assertReleaseCmdPins rejects folded run: >- bundle step without script argument", () => {
  const rel = ".github/workflows/engine-release.yml";
  const folded = [
    "name: Engine release",
    "jobs:",
    "  release:",
    "    runs-on: ubuntu-22.04",
    "    steps:",
    "      - run: >-",
    '          mkdir -p "$ASSETS" &&',
    "          node tooling/build-node-bundle.ts",
    '          "$ASSETS/agent-orchestration-node.mjs"',
    "      - run: |",
    "          node tooling/native-build.ts linux-x64-gnu out",
  ].join("\n");
  const renamed = folded.replace("agent-orchestration-node.mjs", "other-bundle.mjs");
  const base = { ...baseRepo(), [rel]: folded };
  const mutated = { ...baseRepo(), [rel]: renamed };
  assert.equal(
    computeSourceHash(snapshotOf(mutated)).hash,
    computeSourceHash(snapshotOf(base)).hash,
  );
  assert.throws(() => assertReleaseCmdPins(rel, folded), /build-node-bundle-cmd argument/u);
});
