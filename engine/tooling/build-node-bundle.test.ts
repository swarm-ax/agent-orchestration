import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { ENGINE_INPUT_FILES, inputDigest, resolveBuildStamp } from "./build-identity.ts";
import { BUNDLE_OPTIONS, bundleSource, hasCheckoutPath } from "./build-node-bundle.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const workflowPath = join(repoRoot, ".github", "workflows", "engine-release.yml");
const builderPath = join(repoRoot, ".github", "workflows", "engine-build.yml");

function makeEngineFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ao-bundle-identity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const engine = join(root, "engine");
  const skill = join(root, "skills", "agent-orchestration");
  mkdirSync(join(engine, "src"), { recursive: true });
  mkdirSync(join(engine, "contracts"), { recursive: true });
  mkdirSync(join(engine, "tooling", "guard"), { recursive: true });
  mkdirSync(join(engine, "tooling", "cross"), { recursive: true });
  mkdirSync(join(engine, "tooling", "parity"), { recursive: true });
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(engine, "src", "native.ts"), "export const ok = 1;\n");
  writeFileSync(join(engine, "src", "cli.ts"), "export const ok = 1;\n");
  writeFileSync(join(engine, "tooling", "guard", "hook.ts"), "export const guard = 1;\n");
  for (const file of ENGINE_INPUT_FILES) {
    writeFileSync(join(engine, file), `fixture:${file}\n`);
  }
  writeFileSync(join(skill, "SKILL.md"), '---\nname: x\nmetadata:\n  version: "1.2.3"\n---\n');
  return { root, engine };
}

await test("BUNDLE_OPTIONS builds cli.ts as non-minified Node 26 ESM with node: externals", () => {
  assert.equal(BUNDLE_OPTIONS.input, "src/cli.ts");
  assert.equal(BUNDLE_OPTIONS.platform, "node");
  assert.equal(BUNDLE_OPTIONS.transform.target, "node26");
  assert.deepEqual(BUNDLE_OPTIONS.transform.define, { "import.meta.main": "false" });
  assert.equal(BUNDLE_OPTIONS.external.test("node:sqlite"), true);
  assert.equal(BUNDLE_OPTIONS.external.test("rolldown"), false);
  assert.equal(BUNDLE_OPTIONS.output.format, "esm");
  assert.equal(BUNDLE_OPTIONS.output.codeSplitting, false);
  assert.equal(BUNDLE_OPTIONS.output.minify, false);
  assert.equal(BUNDLE_OPTIONS.output.sourcemap, false);
});

const STAMP = { engineVersion: "1.2.3", sourceTree: "a".repeat(40) };
const MAIN_SOURCE = [
  'import { DatabaseSync } from "node:sqlite";',
  "export const version = process.env.AO_BUILD_ENGINE_VERSION;",
  "export const tree = process.env.AO_BUILD_SOURCE_TREE;",
  "export const hash = process.env.COMPILED_ENGINE_SOURCE_HASH;",
  "console.log(version, tree, hash, import.meta.main, DatabaseSync);",
  'await import("./lazy.ts");',
].join("\n");

function makeBundleFixture(t: TestContext) {
  const { root, engine } = makeEngineFixture(t);
  const write = (name: string, text: string) => writeFileSync(join(engine, "src", name), text);
  for (const file of ["package.json", "tsconfig.json"]) writeFileSync(join(engine, file), "{}\n");
  write("cli.ts", 'import "./build-stamp.ts";\n');
  write("native.ts", 'import "./build-stamp.ts";\n');
  write("lazy.ts", 'console.log("lazy module");\n');
  write("build-stamp.ts", MAIN_SOURCE);
  write("main.ts", 'import "./build-stamp.ts";\n');
  return { root, engine, write };
}

await test("bundleSource stamps build-stamp.ts, inlines dynamic imports, and rejects incomplete bundles", async (t) => {
  const { engine, write } = makeBundleFixture(t);
  const text = await bundleSource(engine, STAMP);
  assert.match(text, /"1\.2\.3"/u);
  assert.ok(text.includes(STAMP.sourceTree));
  assert.match(text, /from "node:sqlite"/u);
  assert.match(text, /lazy module/u);
  assert.doesNotMatch(text, /import\.meta\.main|process\.env|lazy\.ts"/u);
  assert.equal(hasCheckoutPath(text, engine), false);

  for (const token of [
    "process.env.AO_BUILD_ENGINE_VERSION",
    "process.env.AO_BUILD_SOURCE_TREE",
    "process.env.COMPILED_ENGINE_SOURCE_HASH",
  ]) {
    write("build-stamp.ts", MAIN_SOURCE.replace(token, '""'));
    await assert.rejects(bundleSource(engine, STAMP), new RegExp(`Expected ${token} in`, "u"));
  }
  write("build-stamp.ts", `import "missing-package";\n${MAIN_SOURCE}`);
  await assert.rejects(
    bundleSource(engine, STAMP),
    /unbundled module load: import "missing-package"/u,
  );
  write("build-stamp.ts", MAIN_SOURCE);
  write("cli.ts", "console.log(1);\n");
  await assert.rejects(bundleSource(engine, STAMP), /Entry did not load .*build-stamp\.ts/u);
});

await test("bundleSource rejects module loads that remain in the emitted bundle", async (t) => {
  const { engine, write } = makeBundleFixture(t);
  for (const load of [
    "await import(process.argv[2]);",
    "require(process.argv[2]);",
    "const load = require; load(process.argv[2]);",
    'import { createRequire as make } from "node:module"; make(import.meta.url)(process.argv[2]);',
    'import * as mod from "node:module"; mod["createRequire"](import.meta.url)("x");',
    'import { Module } from "node:module"; new Module("").require(process.argv[2]);',
    'import * as mod from "node:module"; console.log(mod);',
    'export { register } from "node:module";',
    'console.log(await import("node:module"));',
    "module.require(process.argv[2]);",
    'globalThis["require"](process.argv[2]);',
    'const obj = globalThis.host; obj["require"](process.argv[2]);',
    "globalThis.host[`require`](process.argv[2]);",
    "globalThis.host?.require?.(process.argv[2]);",
    "(0, globalThis.host.require)(process.argv[2]);",
    "const load = globalThis.host.require; load(process.argv[2]);",
    "const { require: load } = globalThis.host; load(process.argv[2]);",
    "process.getBuiltinModule(process.argv[2]);",
    'process["getBuiltinModule"]("node:module");',
    "const { getBuiltinModule } = process; getBuiltinModule(process.argv[2]);",
    'export * from "missing-package";',
    'export { x } from "missing-package"; console.log(1);',
  ]) {
    write("cli.ts", `import "./main.ts";\n${load}\n`);
    await assert.rejects(bundleSource(engine, STAMP), /unbundled module load/u, load);
  }
  write("cli.ts", 'import "./main.ts";\nconsole.log(await import("node:os"), "require(x)");\n');
  assert.match(await bundleSource(engine, STAMP), /import\("node:os"\)/u);
});

await test("bundleSource stamps environment reads, not comments, strings, or other access forms", async (t) => {
  const { engine, write } = makeBundleFixture(t);
  const name = "COMPILED_ENGINE_SOURCE_HASH";
  const read = `process.env.${name}`;
  for (const replacement of [
    `"" /* ${read} */`,
    `"${read}"`,
    `process.env["${name}"] /* ${read} */`,
    `process.env?.${name}`,
  ]) {
    write("build-stamp.ts", MAIN_SOURCE.replace(read, replacement));
    await assert.rejects(bundleSource(engine, STAMP), new RegExp(`Expected ${read} in`, "u"));
  }
  for (const extra of [
    `console.log(process.env["${name}"]);`,
    `console.log(process.env[\`${name}\`]);`,
    `const { ${name}: sealed } = process.env; console.log(sealed);`,
    `const env = process.env; console.log(env.${name});`,
  ]) {
    write("build-stamp.ts", `${MAIN_SOURCE}\n${extra}`);
    await assert.rejects(
      bundleSource(engine, STAMP),
      new RegExp(`Unstamped reference to ${name} in`, "u"),
    );
  }
  write("build-stamp.ts", `${MAIN_SOURCE}\nconsole.log("é ${read} is unset"); // ${read}\n`);
  assert.match(await bundleSource(engine, STAMP), /é process\.env\.COMPILED_\w+ is unset/u);
});

await test("bundleSource builds from a symlinked engine root without leaking either path", async (t) => {
  const { root, engine, write } = makeBundleFixture(t);
  const link = join(root, "linked", "engine");
  mkdirSync(join(root, "linked"));
  symlinkSync(engine, link);
  assert.equal(await bundleSource(link, STAMP), await bundleSource(engine, STAMP));
  for (const path of [link, realpathSync(engine)]) {
    write("cli.ts", `import "./main.ts";\nconsole.log("${path}/src/cli.ts");\n`);
    await assert.rejects(bundleSource(link, STAMP), /build machine checkout path/u);
  }
});

await test("inputDigest changes when lockfile, bundler config, build script, or source changes", (t) => {
  const { engine } = makeEngineFixture(t);
  const baseline = inputDigest(engine);
  assert.match(baseline, /^[0-9a-f]{64}$/u);
  assert.equal(inputDigest(engine), baseline);

  const covered = [
    "pnpm-lock.yaml",
    "package.json",
    "tooling/build-node-bundle.ts",
    "tooling/build-identity.ts",
    "tooling/native-build.ts",
    "tooling/native-build-exchange.ts",
    "tooling/cross/exchange.zig",
    "tooling/native-build-lowering.ts",
    "tooling/native-build-targets.ts",
    "tooling/parity/scriptc-map-iter-guard.ts",
    "tsconfig.json",
    "pnpm-workspace.yaml",
    "tooling/cross/pnpm-lock.yaml",
    "src/native.ts",
    "tooling/guard/hook.ts",
    "contracts/cli-v1.json",
    "contracts/swarmready-tools.json",
    "contracts/wire-v1.json",
    "bridge.py",
  ];
  for (const file of covered) {
    const full = join(engine, file);
    const before = readFileSync(full, "utf8");
    writeFileSync(full, before + "\nchanged\n");
    const after = inputDigest(engine);
    assert.notEqual(after, baseline, `expected ${file} to change inputDigest`);
    writeFileSync(full, before);
    assert.equal(inputDigest(engine), baseline, `expected restoring ${file} to restore digest`);
  }
});

await test("resolveBuildStamp validates inputs and falls back to inputDigest outside git", (t) => {
  const { engine } = makeEngineFixture(t);
  const digest = inputDigest(engine);
  assert.deepEqual(resolveBuildStamp(digest, engine, {}), {
    engineVersion: "1.2.3",
    sourceTree: digest,
  });
  const explicitTree = "a".repeat(40);
  assert.deepEqual(
    resolveBuildStamp(digest, engine, {
      AO_BUILD_ENGINE_VERSION: "2.0.0",
      AO_BUILD_SOURCE_TREE: explicitTree,
    }),
    { engineVersion: "2.0.0", sourceTree: explicitTree },
  );
  assert.throws(
    () => resolveBuildStamp(digest, engine, { AO_BUILD_ENGINE_VERSION: "bad" }),
    /Invalid AO_BUILD_ENGINE_VERSION/u,
  );
  assert.throws(
    () => resolveBuildStamp(digest, engine, { AO_BUILD_SOURCE_TREE: "bad" }),
    /Invalid AO_BUILD_SOURCE_TREE/u,
  );
});

await test("engine-build.yml isolates the native build's scriptc cache", () => {
  const workflow = readFileSync(builderPath, "utf8");
  const buildStep =
    workflow.split("- name: Build the targets of this leg")[1]?.split("\n      - name:")[0] ?? "";
  assert.match(
    buildStep,
    /export SCRIPTC_CACHE_DIR="\$RUNNER_TEMP\/scriptc-cache"\n\s*lowered="\$RUNNER_TEMP\/native\.lowered"\n\s*trap 'rm -f -- "\$lowered"; rm -rf -- "\$SCRIPTC_CACHE_DIR"' EXIT\n\s*rm -rf -- "\$SCRIPTC_CACHE_DIR"\n\s*mkdir -- "\$SCRIPTC_CACHE_DIR"[\s\S]*node tooling\/native-build\.ts/u,
  );
});

await test("engine-release.yml builds, self-checks, attests, manifests, and publishes the Node bundle", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  const jobs = workflow.split("\njobs:\n")[1] ?? "";
  const jobNames = [...jobs.matchAll(/^  ([\w-]+):$/gmu)].map((match) => match[1]);
  assert.deepEqual(jobNames, ["check", "build", "assemble", "release"]);

  assert.match(workflow, /^permissions:\n  contents: read\n/mu);
  assert.match(
    jobs,
    /\n  release:\n[\s\S]*    permissions: \{ contents: write, id-token: write, attestations: write, actions: read \}\n/u,
  );

  assert.match(
    jobs,
    /\n  build:\n(?: {4}.*\n)*? {4}uses: \.\/\.github\/workflows\/engine-build\.yml(?: #.*)?\n/u,
    "engine-release.yml must call the shared build",
  );
  assert.match(jobs, /\n  assemble:\n {4}needs: \[check, build\]\n/u);
  assert.match(
    readFileSync(builderPath, "utf8"),
    /node tooling\/build-node-bundle\.ts "\$ASSETS\/agent-orchestration-node\.mjs"/u,
    "missing build-node-bundle.ts step in engine-build.yml",
  );

  const checkStep =
    workflow
      .split("- name: Check the stamp of the x64 binaries and Node 26 bundle")[1]
      ?.split("\n      - name:")[0] ?? "";
  assert.ok(checkStep.length > 0, "missing stamp check step in engine-release.yml");
  assert.doesNotMatch(checkStep, /::warning::/u, "stamp checks must fail, not warn");
  for (const comparison of [
    String.raw`\[ "\$clean" = "\$spoofed" \]`,
    String.raw`\[ "\$clean" = "\$\{expected:=\$clean\}" \]`,
  ]) {
    assert.match(
      checkStep,
      new RegExp(`${comparison} \\|\\| \\{ echo "::error::[^"]+"; exit 1; \\}`, "u"),
    );
  }
  assert.match(
    checkStep,
    /COMPILED_ENGINE_SOURCE_HASH=spoof AO_BUILD_SOURCE_HASH=spoof AO_BUILD_ENGINE_VERSION=spoof AO_BUILD_SOURCE_TREE=spoof "\$@" --self-check/u,
  );
  assert.match(
    checkStep,
    /check_stamp "\$\(command -v node\)" "\$ASSETS\/agent-orchestration-node\.mjs"/u,
  );

  const manifestIdx = workflow.indexOf('--node "$ASSETS/agent-orchestration-node.mjs"');
  const assembleIdx = workflow.indexOf("\n  assemble:\n");
  assert.ok(manifestIdx > assembleIdx, "release-manifest.ts must receive --node in assemble");

  const attestStep =
    workflow.split("- name: Attest the build provenance")[1]?.split("\n      - name:")[0] ?? "";
  assert.ok(attestStep.length > 0, "missing Attest the build provenance step");
  const attestIdx = workflow.indexOf("- name: Attest the build provenance");
  assert.ok(attestIdx > manifestIdx, "attestation must run after the manifest");
  const subjectMatch = /subject-path:\s*(.+)/u.exec(attestStep);
  assert.ok(subjectMatch !== null, "missing subject-path in attestation step");
  const subjectPath = (subjectMatch[1] ?? "").trim();
  const coversBundle =
    subjectPath === "${{ env.ASSETS }}/*" || subjectPath.includes("agent-orchestration-node.mjs");
  assert.ok(
    coversBundle,
    `attest-build-provenance subject-path (${subjectPath}) must cover agent-orchestration-node.mjs`,
  );

  const publishStep = workflow.split("- name: Publish the GitHub Release")[1] ?? "";
  assert.match(publishStep, /gh release create "\$GITHUB_REF_NAME" "\$ASSETS"\/\*/u);
  assert.match(publishStep, /jq -er '\.node\.sha256' "\$ASSETS\/manifest\.json"/u);
  assert.match(publishStep, /agent-orchestration-node\.mjs sha256:/u);
});

await test("copying engine fixture to a second path gives the same inputDigest", (t) => {
  const { root, engine } = makeEngineFixture(t);
  const copyRoot = join(root, "relocated-copy");
  cpSync(engine, copyRoot, { recursive: true });
  assert.equal(inputDigest(engine), inputDigest(copyRoot));
});

await test("hasCheckoutPath avoids short-root false positives while catching leaked checkout paths", () => {
  const clean = [
    'const label = "/repository";',
    'const flag = "/word";',
    "const path = `${engine}/src/${name}`;",
    'const ref = "src/native.ts";',
  ].join("\n");
  for (const root of ["/repo/engine", "/w/engine", "/src/engine"]) {
    assert.equal(hasCheckoutPath(clean, root), false, `false positive for ${root}`);
  }
  assert.equal(hasCheckoutPath('const a = "/repo/engine/src/native.ts";', "/repo/engine"), true);
  assert.equal(hasCheckoutPath('const b = "/w/skills/catalog.yaml";', "/w/engine"), true);
  assert.equal(hasCheckoutPath("// file:///src/engine/src/main.ts", "/src/engine"), true);
});
