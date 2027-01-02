import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import test from "node:test";

import { selectProcessTests } from "./select-process-tests.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const ENGINE_ROOT = join(REPO_ROOT, "engine");

const REAL_REPO_FILES = globSync("**/*", {
  cwd: ENGINE_ROOT,
  exclude: ["**/node_modules/**"],
  withFileTypes: true,
})
  .filter((entry) => entry.isFile())
  .map((entry) => {
    const rel = entry.parentPath
      .slice(ENGINE_ROOT.length)
      .replaceAll("\\", "/")
      .replace(/^\//u, "");
    return rel === "" ? entry.name : `${rel}/${entry.name}`;
  })
  .sort();

const realSourceCache = new Map<string, string>();
const readRealSource = (file: string): string => {
  let text = realSourceCache.get(file);
  if (text === undefined) {
    text = readFileSync(join(ENGINE_ROOT, file), "utf8");
    realSourceCache.set(file, text);
  }
  return text;
};

const selectReal = (changedPaths: readonly string[]) =>
  selectProcessTests({
    event: "pull_request",
    changedPaths,
    repoRoot: REPO_ROOT,
    allFiles: REAL_REPO_FILES,
    readSource: readRealSource,
  });

function runSynthetic(sources: Readonly<Record<string, string>>, changed: readonly string[]) {
  const allFiles = Object.keys(sources).sort();
  return selectProcessTests({
    event: "pull_request",
    changedPaths: changed.map((file) => `engine/${file}`),
    allFiles,
    readSource: (file) => sources[file] ?? "",
    weights: new Map(),
  });
}

void test("A-1: type-only edges do not select ordinary Node tests, but do select scriptc-compiling tests", () => {
  const sources = {
    "src/types/model.ts": "export type Model = { id: string };\nexport const runtimeVal = 1;\n",
    "src/types/reexport.ts":
      'export type { Model } from "./model.ts";\nexport { type Model as M2 } from "./model.ts";\nexport type * from "./model.ts";\n',
    "src/node-only/consumer.ts":
      'import type { Model } from "../types/model.ts";\nimport { type M2 } from "../types/reexport.ts";\nexport const ok = (x: Model | M2): string => x.id;\n',
    "src/node-only/consumer.process.test.ts": 'import { ok } from "./consumer.ts";\nvoid ok;\n',
    "src/native-probe/probe.ts":
      'import type { Model } from "../types/model.ts";\nexport const probe = (x: Model) => x.id;\n',
    "src/native-probe/scriptc-url.process.test.ts": [
      'import { spawnSync } from "node:child_process";',
      'import { join } from "node:path";',
      'import { fileURLToPath } from "node:url";',
      'const engine = fileURLToPath(new URL("../..", import.meta.url));',
      'const probe = join(engine, "src", "native-probe", "probe.ts");',
      'const scriptc = join(engine, "node_modules", ".bin", "scriptc");',
      'spawnSync(scriptc, ["build", probe]);',
    ].join("\n"),
    "src/native-probe/daemon-client.ts":
      'import type { Model } from "../types/model.ts";\nexport const run = (m: Model) => m.id;\n',
    "tooling/scriptc-cli-arg.process.test.ts": [
      'import { spawnSync } from "node:child_process";',
      'const scriptc = "node_modules/.bin/scriptc";',
      'spawnSync(scriptc, ["coverage", "src/native-probe/daemon-client.ts"]);',
    ].join("\n"),
    "src/other/unrelated.process.test.ts": "export const u = 1;\n",
  };

  const editedModel = runSynthetic(sources, ["src/types/model.ts"]);
  assert.equal(editedModel.full, false);
  assert.equal(editedModel.files.includes("src/node-only/consumer.process.test.ts"), false);
  assert.equal(editedModel.files.includes("src/native-probe/scriptc-url.process.test.ts"), true);
  assert.equal(editedModel.files.includes("tooling/scriptc-cli-arg.process.test.ts"), true);
  assert.equal(editedModel.files.includes("src/other/unrelated.process.test.ts"), false);
});

void test("A-1.2: mixed imports, side-effect imports, non-type export *, enum, and namespace stay in runtime graph", () => {
  const sources = {
    "src/a/mixed-target.ts": "export type T = number;\nexport const valB = 2;\n",
    "src/b/mixed-consumer.process.test.ts":
      'import { type T, valB } from "../a/mixed-target.ts";\nexport const x: T = valB;\n',
    "src/a/effect.ts": "globalThis.__ran = true;\n",
    "src/c/effect-consumer.process.test.ts": 'import "../a/effect.ts";\n',
    "src/a/star-target.ts": "export const s = 1;\n",
    "src/d/star-re.ts": 'export * from "../a/star-target.ts";\n',
    "src/d/star-consumer.process.test.ts": 'import { s } from "./star-re.ts";\nvoid s;\n',
    "src/a/enum-ns.ts": "export enum Kind { A = 1 }\nexport namespace Ns { export const v = 2; }\n",
    "src/e/enum-consumer.process.test.ts":
      'import { Kind, Ns } from "../a/enum-ns.ts";\nvoid Kind.A;\nvoid Ns.v;\n',
  };

  assert.ok(
    runSynthetic(sources, ["src/a/mixed-target.ts"]).files.includes(
      "src/b/mixed-consumer.process.test.ts",
    ),
  );
  assert.ok(
    runSynthetic(sources, ["src/a/effect.ts"]).files.includes(
      "src/c/effect-consumer.process.test.ts",
    ),
  );
  assert.ok(
    runSynthetic(sources, ["src/a/star-target.ts"]).files.includes(
      "src/d/star-consumer.process.test.ts",
    ),
  );
  assert.ok(
    runSynthetic(sources, ["src/a/enum-ns.ts"]).files.includes(
      "src/e/enum-consumer.process.test.ts",
    ),
  );
});

void test("A-2: pure barrels resolve named imports through single and chained barrels and select all consumers on barrel self-edit", () => {
  const sources = {
    "src/pkg/sub/a.ts": "export const fnA = 1;\n",
    "src/pkg/sub/b.ts": "export const fnB = 2;\n",
    "src/pkg/sub/entry.ts": 'export * from "./a.ts";\nexport * from "./b.ts";\n',
    "src/pkg/entry.ts": 'export * from "./sub/entry.ts";\n',
    "src/c1/uses-a.process.test.ts": 'import { fnA } from "../pkg/entry.ts";\nvoid fnA;\n',
    "src/c2/uses-b.process.test.ts": 'import { fnB } from "../pkg/entry.ts";\nvoid fnB;\n',
    "src/c3/other.process.test.ts": "export const z = 0;\n",
  };

  const editA = runSynthetic(sources, ["src/pkg/sub/a.ts"]);
  assert.equal(editA.files.includes("src/c1/uses-a.process.test.ts"), true);
  assert.equal(editA.files.includes("src/c2/uses-b.process.test.ts"), false);

  const editSubBarrel = runSynthetic(sources, ["src/pkg/sub/entry.ts"]);
  assert.equal(editSubBarrel.files.includes("src/c1/uses-a.process.test.ts"), true);
  assert.equal(editSubBarrel.files.includes("src/c2/uses-b.process.test.ts"), true);

  const editTopBarrel = runSynthetic(sources, ["src/pkg/entry.ts"]);
  assert.equal(editTopBarrel.files.includes("src/c1/uses-a.process.test.ts"), true);
  assert.equal(editTopBarrel.files.includes("src/c2/uses-b.process.test.ts"), true);
});

void test("A-2: export * as ns, export * collisions, and non-pure barrels fail closed to all consumers", () => {
  const starAsNs = {
    "src/p/a.ts": "export const a = 1;\n",
    "src/p/b.ts": "export const b = 2;\n",
    "src/p/entry.ts": 'export { a } from "./a.ts";\nexport * as bNs from "./b.ts";\n',
    "src/c/uses-a.process.test.ts": 'import { a } from "../p/entry.ts";\nvoid a;\n',
  };
  assert.equal(
    runSynthetic(starAsNs, ["src/p/b.ts"]).files.includes("src/c/uses-a.process.test.ts"),
    true,
  );

  const collision = {
    "src/p/a.ts": "export const dup = 1;\nexport const onlyA = 2;\n",
    "src/p/b.ts": "export const dup = 3;\nexport const onlyB = 4;\n",
    "src/p/entry.ts": 'export * from "./a.ts";\nexport * from "./b.ts";\n',
    "src/c/uses-a.process.test.ts": 'import { onlyA } from "../p/entry.ts";\nvoid onlyA;\n',
  };
  assert.equal(
    runSynthetic(collision, ["src/p/b.ts"]).files.includes("src/c/uses-a.process.test.ts"),
    true,
  );

  const impure = {
    "src/p/a.ts": "export const a = 1;\n",
    "src/p/b.ts": "export const b = 2;\n",
    "src/p/entry.ts":
      'export * from "./a.ts";\nexport * from "./b.ts";\nexport const localVal = 3;\n',
    "src/c/uses-a.process.test.ts": 'import { a } from "../p/entry.ts";\nvoid a;\n',
  };
  assert.equal(
    runSynthetic(impure, ["src/p/b.ts"]).files.includes("src/c/uses-a.process.test.ts"),
    true,
  );
});

void test("A-2.1: extractPathLiteralSpecs pointing at a pure barrel connects to its full outgoing closure", () => {
  const sources = {
    "src/forge/leaf.ts": "export const leaf = 1;\n",
    "src/forge/other.ts": "export const other = 2;\n",
    "src/forge/entry.ts": 'export * from "./leaf.ts";\nexport * from "./other.ts";\n',
    "src/remote/loader.process.test.ts":
      'export const u = new URL("../forge/entry.ts", import.meta.url).href;\n',
    "src/unrelated/u.process.test.ts": "export const ok = 1;\n",
  };
  assert.equal(
    runSynthetic(sources, ["src/forge/leaf.ts"]).files.includes(
      "src/remote/loader.process.test.ts",
    ),
    true,
  );

  const realForgeLeaf = selectReal(["engine/src/commands/landing/forge/py-repr.ts"]);
  assert.equal(realForgeLeaf.full, false);
  assert.equal(
    realForgeLeaf.files.includes("src/commands/landing/forge/entry.process.test.ts"),
    true,
  );
});

void test("A-2.2: cross-directory module behind a pure barrel guarantees at least one consumer or subtree test of the barrel", () => {
  const withConsumer = {
    "src/alpha/leaf.ts": "export const fromAlpha = 1;\n",
    "src/beta/local.ts": "export const fromBeta = 2;\n",
    "src/beta/entry.ts":
      'export { fromAlpha } from "../alpha/leaf.ts";\nexport { fromBeta } from "./local.ts";\n',
    "src/gamma/consumer.process.test.ts":
      'import { fromBeta } from "../beta/entry.ts";\nvoid fromBeta;\n',
    "src/delta/other.process.test.ts": "export const d = 1;\n",
  };
  const resWithConsumer = runSynthetic(withConsumer, ["src/alpha/leaf.ts"]);
  assert.equal(resWithConsumer.files.includes("src/gamma/consumer.process.test.ts"), true);
  assert.equal(resWithConsumer.files.includes("src/delta/other.process.test.ts"), false);

  const withSubtreeFallback = {
    "src/alpha/leaf.ts": "export const fromAlpha = 1;\n",
    "src/beta/local.ts": "export const fromBeta = 2;\n",
    "src/beta/entry.ts":
      'export { fromAlpha } from "../alpha/leaf.ts";\nexport { fromBeta } from "./local.ts";\n',
    "src/beta/beta.process.test.ts": "export const b = 1;\n",
    "src/delta/other.process.test.ts": "export const d = 1;\n",
  };
  const resWithSubtree = runSynthetic(withSubtreeFallback, ["src/alpha/leaf.ts"]);
  assert.equal(resWithSubtree.files.includes("src/beta/beta.process.test.ts"), true);
  assert.equal(resWithSubtree.files.includes("src/delta/other.process.test.ts"), false);
});

void test("A-2.3: import * as ns resolves non-escaping property reads and fails closed on every escape form", () => {
  const nonEscaping = {
    "src/p/a.ts": "export const fnA = () => 1;\nexport type MyType = number;\n",
    "src/p/b.ts": "export const fnB = () => 2;\n",
    "src/p/entry.ts": 'export * from "./a.ts";\nexport * from "./b.ts";\n',
    "src/c/ns-safe.process.test.ts": [
      'import * as ns from "../p/entry.ts";',
      "type T = typeof ns;",
      "type U = ns.MyType;",
      "const obj = { ns: 1 };",
      "export const v: U = ns.fnA();",
      "export type Keep = T;",
      "void obj.ns;",
    ].join("\n"),
  };
  assert.equal(
    runSynthetic(nonEscaping, ["src/p/a.ts"]).files.includes("src/c/ns-safe.process.test.ts"),
    true,
  );
  assert.equal(
    runSynthetic(nonEscaping, ["src/p/b.ts"]).files.includes("src/c/ns-safe.process.test.ts"),
    false,
  );

  const escapeBodies: readonly [string, string][] = [
    ["typeof js expr", "export const x = typeof ns;"],
    ["destructuring", "const { fnA } = ns; void fnA;"],
    ["param destructuring", "export function f({ fnA } = ns) { return fnA; }"],
    ["spread", "export const x = { ...ns };"],
    ["computed dynamic key", "const k = 'fnA'; export const x = ns[k];"],
    ["computed literal key", "export const x = ns['fnA'];"],
    ["re-export", "export { ns };"],
    ["default export", "export default ns;"],
    ["call argument", "export const x = Object.keys(ns);"],
    ["assignment rhs", "export const ref = ns;"],
    ["return value", "export function g() { return ns; }"],
    ["in operand", "export const x = 'fnA' in ns;"],
    ["shorthand object prop", "export const x = { ns };"],
    ["ts-as expression", "export const x = (ns as Record<string, unknown>).fnA;"],
    ["unused load-only", "export const x = 1;"],
  ];

  for (const [label, body] of escapeBodies) {
    const sources = {
      "src/p/a.ts": "export const fnA = () => 1;\n",
      "src/p/b.ts": "export const fnB = () => 2;\n",
      "src/p/entry.ts": 'export * from "./a.ts";\nexport * from "./b.ts";\n',
      "src/c/ns-escape.process.test.ts": `import * as ns from "../p/entry.ts";\n${body}\n`,
    };
    assert.equal(
      runSynthetic(sources, ["src/p/b.ts"]).files.includes("src/c/ns-escape.process.test.ts"),
      true,
      `expected fail-closed escape for: ${label}`,
    );
  }
});

void test("A-3: subtreeTests exemption applies ONLY to the 2 approved helpers and static guard catches any sibling reference", () => {
  const budgetRes = selectReal(["engine/tooling/runner-pool-budget.ts"]);
  assert.equal(budgetRes.full, false);
  assert.equal(budgetRes.files.includes("tooling/select-process-tests.process.test.ts"), true);
  assert.equal(budgetRes.files.includes("tooling/engine-marker.process.test.ts"), false);

  const preloadRes = selectReal(["engine/tooling/tests/rpc-key-preload.ts"]);
  assert.equal(preloadRes.full, false);
  assert.equal(preloadRes.files.includes("src/slice-router/keyed-cli.process.test.ts"), true);
  assert.equal(preloadRes.files.includes("tooling/tests/local-slot.process.test.ts"), false);

  const otherToolingHelper = runSynthetic(
    {
      "tooling/tests/other-helper.ts": "export const h = 1;\n",
      "tooling/tests/sibling.process.test.ts": "export const ok = 1;\n",
    },
    ["tooling/tests/other-helper.ts"],
  );
  assert.equal(otherToolingHelper.files.includes("tooling/tests/sibling.process.test.ts"), true);

  const exemptHelpers = [
    "tooling/runner-pool-budget.ts",
    "tooling/tests/rpc-key-preload.ts",
  ] as const;
  const toolingProcessTests = REAL_REPO_FILES.filter(
    (file) => file.startsWith("tooling/") && file.endsWith(".process.test.ts"),
  );
  for (const helper of exemptHelpers) {
    const stem = posix.basename(helper, ".ts");
    const selected = new Set(selectReal([`engine/${helper}`]).files);
    const leaked = toolingProcessTests.filter(
      (file) => !selected.has(file) && readRealSource(file).includes(stem),
    );
    assert.deepEqual(
      leaked,
      [],
      `sibling process test(s) mention ${stem} outside reverseClosure for ${helper}: ${leaked.join(", ")}`,
    );
  }
});

void test("real-repo sanity: select-process-graph.ts is global input and pure types file stays bounded while keeping scriptc coverage", () => {
  const graphSelf = selectReal(["engine/tooling/select-process-graph.ts"]);
  assert.equal(graphSelf.full, true);
  const astSelf = selectReal(["engine/tooling/select-process-ast.ts"]);
  assert.equal(astSelf.full, true);

  const ports = selectReal(["engine/src/commands/landing/ports.ts"]);
  assert.equal(ports.full, false);
  assert.ok(
    ports.files.length < 400,
    `expected bounded selection for ports.ts, got ${ports.files.length}`,
  );
  assert.equal(ports.files.includes("src/slice-router/write-guard-native.process.test.ts"), true);

  const daemonClient = selectReal(["engine/src/daemon-client.ts"]);
  assert.equal(daemonClient.full, false);
  assert.equal(daemonClient.files.includes("tooling/daemon-client-native.process.test.ts"), true);
});
