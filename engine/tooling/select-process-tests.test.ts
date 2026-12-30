import assert from "node:assert/strict";
import {
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, posix, resolve } from "node:path";
import test from "node:test";

import fc from "fast-check";

import { extractRelativeImports } from "./engine-source-hash.ts";
import { scratchRoot } from "./scratch-root.ts";
import {
  MAX_PROCESS_SHARDS,
  MAX_SHARD_WEIGHT_BUDGET,
  MUST_ANSWER_TEST,
  budgetAdvisory,
  TARGET_SHARD_WEIGHT,
  computeShardPlan,
  isIgnoredPath,
  selectProcessTests,
} from "./select-process-tests.ts";

const expectedShards = (count: number) =>
  Array.from({ length: count }, (_, index) => `${index + 1}/${count}`);
const FULL_SHARDS = expectedShards(MAX_PROCESS_SHARDS);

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

const selectReal = (
  options: Omit<Parameters<typeof selectProcessTests>[0], "allFiles" | "readSource" | "repoRoot">,
) =>
  selectProcessTests({
    ...options,
    repoRoot: REPO_ROOT,
    allFiles: REAL_REPO_FILES,
    readSource: readRealSource,
  });

function forwardReachable(
  start: string,
  allFiles: ReadonlySet<string>,
  readSource: (path: string) => string,
): Set<string> {
  const seen = new Set<string>([start]);
  const queue = [start];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined || !/\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/u.test(current)) continue;
    for (const spec of extractRelativeImports(readSource(current), current)) {
      const target = posix.normalize(posix.join(posix.dirname(current), spec));
      if (allFiles.has(target) && !seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return seen;
}

void test("real-repo table: leaf command, shared helper, test-only, docs-only, global, unknown, deleted/renamed", () => {
  const fullRef = selectProcessTests({ event: "merge_group", repoRoot: REPO_ROOT });
  assert.equal(fullRef.full, true);
  assert.deepEqual(fullRef.shards, FULL_SHARDS);
  assert.ok(fullRef.files.length > 400);

  const leaf = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/src/commands/review/read-journal.ts"],
    repoRoot: REPO_ROOT,
  });
  assert.equal(leaf.full, false);
  assert.ok(leaf.files.length > 0 && leaf.files.length < fullRef.files.length);
  assert.ok(leaf.files.includes("src/commands/review/read-journal-host.process.test.ts"));
  assert.ok(leaf.files.includes("src/commands/review/cap-flow.process.test.ts"));
  assert.ok(leaf.files.includes(MUST_ANSWER_TEST));
  assert.ok(leaf.shardCount >= 1 && leaf.shardCount <= MAX_PROCESS_SHARDS);

  const shared = selectReal({
    event: "pull_request",
    changedPaths: ["engine/src/commands/shared/result.ts"],
  });
  assert.equal(shared.full, false);
  assert.ok(shared.files.length > leaf.files.length);
  assert.ok(shared.files.some((file) => file.startsWith("src/commands/board/")));
  assert.ok(shared.files.some((file) => file.startsWith("src/commands/review/")));
  assert.ok(shared.files.includes(MUST_ANSWER_TEST));
  assert.ok(shared.shardCount >= 2 && shared.shardCount <= MAX_PROCESS_SHARDS);

  const unitOnly = selectReal({
    event: "pull_request",
    changedPaths: ["engine/src/slice-router/stages.test.ts"],
  });
  assert.equal(unitOnly.full, false);
  assert.deepEqual(unitOnly.files, []);
  assert.deepEqual(unitOnly.shards, []);
  assert.equal(unitOnly.shardCount, 0);

  const processOnly = selectReal({
    event: "pull_request",
    changedPaths: ["engine/src/commands/review/cap-flow.process.test.ts"],
  });
  assert.equal(processOnly.full, false);
  assert.deepEqual(processOnly.files, ["src/commands/review/cap-flow.process.test.ts"]);
  assert.deepEqual(processOnly.shards, ["1/1"]);

  const exclusiveOnly = selectReal({
    event: "pull_request",
    changedPaths: ["engine/src/daemon.process.test.ts"],
  });
  assert.equal(exclusiveOnly.full, false);
  assert.deepEqual(exclusiveOnly.files, []);
  assert.deepEqual(exclusiveOnly.shards, []);

  const ignoredTable = (
    "README.md AGENTS.md CODING_STANDARDS.md LICENSE .gitignore ruff.toml skills-lock.json " +
    "engine/README.md engine/.oxfmtrc.json engine/knip.json engine/knip.config.ts " +
    "engine/knip.d/README.md .github/pull_request_template.md " +
    ".github/CODEOWNERS docs/note.md changes/sample.md .agents/skills/writing-for-agents/SKILL.md " +
    ".claude-plugin/plugin.json .github/ISSUE_TEMPLATE/bug.md " +
    "tools/added-comments/engine/src/sample.ts.json " +
    "skills/agent-orchestration/engine-changes/0123456789abcdef"
  ).split(" ");
  for (const path of ignoredTable) {
    const ignored = selectReal({
      event: "pull_request",
      changedPaths: [path],
    });
    assert.equal(ignored.full, false, path);
    assert.deepEqual(ignored.files, [], path);
    assert.deepEqual(ignored.shards, [], path);
    assert.equal(ignored.shardCount, 0, path);
  }

  const leafPlusPolicy = selectReal({
    event: "pull_request",
    changedPaths: ["engine/src/commands/review/read-journal.ts", ".agents/orchestration.md"],
  });
  assert.equal(leafPlusPolicy.full, true);
  assert.deepEqual(leafPlusPolicy.shards, FULL_SHARDS);
  assert.ok(leafPlusPolicy.files.includes("src/mcp/entry.process.test.ts"));
  assert.ok(leafPlusPolicy.files.includes("src/core/policy.process.test.ts"));

  const toolingHook = selectReal({
    event: "pull_request",
    changedPaths: ["engine/tooling/discovery-post-tool-use.ts"],
  });
  assert.equal(toolingHook.full, false);
  assert.ok(toolingHook.files.includes("src/host/discovery-capture.process.test.ts"));

  const writeGuardProbe = selectReal({
    event: "pull_request",
    changedPaths: ["engine/tooling/write-guard-native-probe.ts"],
  });
  assert.equal(writeGuardProbe.full, false);
  assert.ok(writeGuardProbe.files.includes("src/slice-router/write-guard-native.process.test.ts"));

  const releaseFixture = selectReal({
    event: "pull_request",
    changedPaths: ["engine/tooling/release/fixtures/0.144.3/changelog.txt"],
  });
  assert.equal(releaseFixture.full, false);
  assert.ok(releaseFixture.files.includes("tooling/release/changelog.process.test.ts"));

  const deletedCmd = selectReal({
    event: "pull_request",
    changedPaths: ["engine/src/commands/review/deleted-helper.ts"],
  });
  assert.equal(deletedCmd.full, false);
  assert.ok(deletedCmd.files.includes("src/commands/review/cap-flow.process.test.ts"));
  assert.ok(deletedCmd.files.includes(MUST_ANSWER_TEST));

  const renamedAcrossAreas = selectReal({
    event: "pull_request",
    changedPaths: [
      "engine/src/commands/review/moved-helper.ts",
      "engine/src/commands/board/moved-helper.ts",
    ],
  });
  assert.equal(renamedAcrossAreas.full, false);
  assert.ok(renamedAcrossAreas.files.includes("src/commands/review/cap-flow.process.test.ts"));
  assert.ok(renamedAcrossAreas.files.includes("src/commands/board/board-host.process.test.ts"));
  assert.ok(renamedAcrossAreas.files.includes(MUST_ANSWER_TEST));

  const deletedProcessTest = selectReal({
    event: "pull_request",
    changedPaths: ["engine/src/commands/review/deleted.process.test.ts"],
  });
  assert.equal(deletedProcessTest.full, false);
  assert.deepEqual(deletedProcessTest.files, []);
});

void test("weights.d fragments select declared tests plus the selector test, even on deletion, and fail closed when malformed or nested", () => {
  const allFiles = [
    "src/alpha/a.process.test.ts",
    "src/beta/b.process.test.ts",
    "src/gamma/c.process.test.ts",
    "src/delta/d.process.test.ts",
    "src/epsilon/e.process.test.ts",
    "tooling/select-process-tests.process.test.ts",
  ];
  const makeReader = (files: Record<string, string>) => (engineRelPath: string) => {
    const content = files[engineRelPath];
    if (content === undefined) {
      const error = Object.assign(new Error(`ENOENT: ${engineRelPath}`), { code: "ENOENT" });
      throw error;
    }
    return content;
  };

  const added = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/tooling/test-timing/weights.d/slow.json"],
    allFiles,
    readSource: makeReader({
      "tooling/test-timing/weights.d/slow.json": JSON.stringify({
        "src/alpha/a.process.test.ts": 95,
      }),
    }),
    weights: new Map([["src/alpha/a.process.test.ts", 95]]),
  });
  assert.equal(added.full, false);
  assert.deepEqual(added.files, [
    "src/alpha/a.process.test.ts",
    "tooling/select-process-tests.process.test.ts",
  ]);
  assert.deepEqual(added.shards, ["1/1"]);

  const deleted = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/tooling/test-timing/weights.d/old.json"],
    allFiles,
    readSource: makeReader({}),
    weights: new Map(),
  });
  assert.equal(deleted.full, false);
  assert.deepEqual(deleted.files, ["tooling/select-process-tests.process.test.ts"]);
  assert.deepEqual(deleted.shards, ["1/1"]);

  const mixed = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/src/beta/helper.ts", "engine/tooling/test-timing/weights.d/slow.json"],
    allFiles,
    readSource: makeReader({
      ...Object.fromEntries(allFiles.map((file) => [file, ""])),
      "tooling/test-timing/weights.d/slow.json": JSON.stringify({
        "src/alpha/a.process.test.ts": 95,
        "src/beta/b.process.test.ts": 5,
      }),
    }),
    weights: new Map(),
  });
  assert.equal(mixed.full, false);
  assert.deepEqual(mixed.files, [
    "src/alpha/a.process.test.ts",
    "src/beta/b.process.test.ts",
    "tooling/select-process-tests.process.test.ts",
  ]);

  for (const [label, path, content] of [
    ["invalid json", "engine/tooling/test-timing/weights.d/bad.json", "{nope"],
    [
      "negative weight",
      "engine/tooling/test-timing/weights.d/neg.json",
      '{"src/alpha/a.process.test.ts": -5}',
    ],
    [
      "nested subdir",
      "engine/tooling/test-timing/weights.d/sub/slow.json",
      '{"src/alpha/a.process.test.ts": 95}',
    ],
    [
      "dotfile",
      "engine/tooling/test-timing/weights.d/.hidden.json",
      '{"src/alpha/a.process.test.ts": 95}',
    ],
    [
      "traversal",
      "engine/tooling/test-timing/weights.d/../process-weights.json",
      '{"src/alpha/a.process.test.ts": 95}',
    ],
    [
      "native test key",
      "engine/tooling/test-timing/weights.d/native.json",
      '{"src/core/policy-native.process.test.ts": 95}',
    ],
    [
      "exclusive test key",
      "engine/tooling/test-timing/weights.d/exclusive.json",
      '{"src/daemon.process.test.ts": 95}',
    ],
    [
      "non-eligible key",
      "engine/tooling/test-timing/weights.d/unknown.json",
      '{"src/alpha/nonexistent.process.test.ts": 95}',
    ],
  ] as const) {
    const res = selectProcessTests({
      event: "pull_request",
      changedPaths: [path],
      allFiles,
      readSource: makeReader({
        [path.slice("engine/".length)]: content,
      }),
      weights: new Map(),
    });
    assert.equal(res.full, true, label);
    assert.equal(res.files.length, allFiles.length, label);
    assert.deepEqual(
      res.shards,
      expectedShards(Math.min(MAX_PROCESS_SHARDS, allFiles.length)),
      label,
    );
  }
});

void test("knip.d fragments are inputs of the knip loader, and malformed knip.d paths fail closed", () => {
  const fragment = "engine/knip.d/my-pr.json";
  assert.equal(isIgnoredPath(fragment), false);
  assert.equal(isIgnoredPath("engine/knip.d/README.md"), true);

  const real = selectReal({ event: "pull_request", changedPaths: [fragment] });
  assert.equal(real.full, false);
  assert.deepEqual(real.files, []);

  const unrelated = "tooling/unrelated.process.test.ts";
  const importer = "tooling/tests/knip-consumer.process.test.ts";
  const sources = new Map([
    ["tooling/knip-config.ts", ""],
    [unrelated, ""],
    [importer, 'import "../knip-config.ts";\n'],
  ]);
  const select = (changedPaths: readonly string[]) =>
    selectProcessTests({
      event: "pull_request",
      changedPaths,
      allFiles: [...sources.keys()].sort(),
      readSource: (file) => sources.get(file) ?? "",
      weights: new Map(),
    });
  const consumed = select([fragment]);
  assert.equal(consumed.full, false);
  assert.deepEqual(consumed.files, [importer]);
  assert.deepEqual(select(["engine/knip.d/README.md"]).files, []);

  for (const path of [
    "engine/knip.d/sub/foo.json",
    "engine/knip.d/foo.txt",
    "engine/knip.d/.json",
    "engine/knip.d/.hidden.json",
    "engine/knip.d/../knip.d/foo.json",
  ]) {
    assert.equal(select([path]).full, true, path);
  }
});

void test("selectProcessTests fails closed on symlinked weights.d fragments", (t) => {
  const repoRoot = mkdtempSync(join(scratchRoot(), "ao-select-symlink-"));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const weightsDir = join(repoRoot, "engine/tooling/test-timing/weights.d");
  mkdirSync(weightsDir, { recursive: true });
  const target = join(repoRoot, "target.json");
  writeFileSync(target, '{"src/alpha/a.process.test.ts": 95}');
  symlinkSync(target, join(weightsDir, "link.json"));

  const allFiles = [
    "src/alpha/a.process.test.ts",
    "src/beta/b.process.test.ts",
    "src/gamma/c.process.test.ts",
    "src/delta/d.process.test.ts",
  ];
  const res = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/tooling/test-timing/weights.d/link.json"],
    allFiles,
    repoRoot,
    weights: new Map(),
  });
  assert.equal(res.full, true);
  assert.equal(res.files.length, allFiles.length);
  assert.deepEqual(res.shards, expectedShards(Math.min(MAX_PROCESS_SHARDS, allFiles.length)));
});

void test("fail-closed branches: non-PR events, missing/bad base, parse error, global inputs, unknown paths", () => {
  const fullCount = selectReal({ event: "merge_group" }).files.length;

  for (const event of ["merge_group", "push", "workflow_dispatch", ""]) {
    const result = selectReal({
      event,
      changedPaths: ["docs/note.md"],
    });
    assert.equal(result.full, true, event);
    assert.equal(result.files.length, fullCount, event);
    assert.deepEqual(result.shards, FULL_SHARDS, event);
  }

  for (const base of [
    undefined,
    "",
    "   ",
    "-invalid",
    "0000000000000000000000000000000000000000",
  ]) {
    const result = selectReal({
      event: "pull_request",
      base,
    });
    assert.equal(result.full, true, String(base));
    assert.equal(result.files.length, fullCount, String(base));
    assert.deepEqual(result.shards, FULL_SHARDS, String(base));
  }

  const globalInputs = (
    "engine/package.json engine/pnpm-lock.yaml pnpm-lock.yaml engine/pnpm-workspace.yaml " +
    "pnpm-workspace.yaml engine/tsconfig.json tsconfig.json engine/.oxlintrc.json .nvmrc " +
    ".agents/orchestration.md .github/workflows/typescript.yml engine/src/cli.ts engine/src/native.ts " +
    "engine/src/core/git-checkout.ts engine/src/core/deleted-core-file.ts " +
    "engine/src/slice-router/router.ts engine/src/slice-router/wire.ts " +
    "engine/src/slice-router/wire-native.ts engine/src/slice-router/resolve.ts " +
    "engine/src/slice-router/stages.ts engine/tooling/run-tests.ts " +
    "engine/tooling/select-process-tests.ts engine/tooling/bridge_checks.py " +
    "engine/tooling/guard/run.sh engine/tooling/function-limits.json " +
    "skills/agent-orchestration/scripts/orch.py " +
    "skills/agent-orchestration/assets/assets.example.yaml " +
    "skills/agent-orchestration/catalog.yaml tests/fixtures/example.json"
  ).split(" ");
  for (const path of globalInputs) {
    const result = selectReal({
      event: "pull_request",
      changedPaths: [path],
    });
    assert.equal(result.full, true, path);
    assert.equal(result.files.length, fullCount, path);
    assert.deepEqual(result.shards, FULL_SHARDS, path);
  }

  const unknownPaths = [
    ".swarmready/oxlint-nested/sample.json",
    "scripts/worktree-setup.sh",
    "tools/validation_key.py",
    "engine/unknown.json",
    "engine/bridge.py",
    "some-unknown-dir/file.txt",
    "skills/agent-orchestration/SKILL.md",
    "engine/src/../package.json",
  ];
  for (const path of unknownPaths) {
    const result = selectReal({
      event: "pull_request",
      changedPaths: [path],
    });
    assert.equal(result.full, true, path);
    assert.equal(result.files.length, fullCount, path);
    assert.deepEqual(result.shards, FULL_SHARDS, path);
  }

  const parseBroken = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/src/alpha/a.ts"],
    allFiles: [
      "src/alpha/a.ts",
      "src/alpha/a.process.test.ts",
      "src/beta/b.process.test.ts",
      "src/gamma/c.process.test.ts",
      "src/delta/d.process.test.ts",
    ],
    readSource: () => "export const broken = (",
    weights: new Map(),
  });
  assert.equal(parseBroken.full, true);
  assert.equal(parseBroken.files.length, 4);
  assert.deepEqual(
    parseBroken.shards,
    expectedShards(Math.min(MAX_PROCESS_SHARDS, parseBroken.files.length)),
  );
});

void test("non-test edits under src/commands* select the handoff guard tests; test-only edits do not", () => {
  const guards = [
    MUST_ANSWER_TEST,
    "src/slice-router/wire-native.process.test.ts",
    "src/commands-routing/select-discovery.process.test.ts",
  ];
  const sources = new Map<string, string>([
    ["src/commands/review/ported.ts", "export const ported = 1;"],
    ["src/commands/review/ported.process.test.ts", "export const ok = true;"],
    ["src/commands/review/other.process.test.ts", "export const ok = true;"],
    ["src/other/unrelated.ts", "export const u = 1;"],
    ["src/other/unrelated.process.test.ts", "export const ok = true;"],
    ...guards.map((file) => [file, "export const ok = true;"] as const),
  ]);
  const allFiles = [...sources.keys()].sort();
  const readSource = (file: string) => sources.get(file) ?? "";
  const weights = new Map<string, number>();
  const select = (changedPath: string) =>
    selectProcessTests({
      event: "pull_request",
      changedPaths: [changedPath],
      allFiles,
      readSource,
      weights,
    }).files;

  const fromPortedCommand = select("engine/src/commands/review/ported.ts");
  for (const guard of guards) {
    assert.ok(fromPortedCommand.includes(guard), `expected ${guard} for a ported command`);
  }

  const fromTestOnly = select("engine/src/commands/review/ported.process.test.ts");
  const fromUnrelated = select("engine/src/other/unrelated.ts");
  for (const guard of guards) {
    assert.equal(fromTestOnly.includes(guard), false, `${guard} must not follow a test-only edit`);
    assert.equal(
      fromUnrelated.includes(guard),
      false,
      `${guard} must not follow an unrelated edit`,
    );
  }
});

void test("reverse import closure, subtree union, and must-answer union work independently", () => {
  const sources = new Map<string, string>([
    ["src/alpha/leaf.ts", "export const leaf = 1;"],
    ["src/beta/mid.ts", 'export { leaf } from "../alpha/leaf.ts";'],
    [
      "src/gamma/far.process.test.ts",
      'export async function run() { return import("../beta/mid.ts"); }',
    ],
    ["src/alpha/subprocess.process.test.ts", "export const ok = true;"],
    ["src/commands/demo/sub.ts", "export const sub = 1;"],
    ["src/commands/demo/sub.process.test.ts", "export const ok = true;"],
    ["src/commands/other/other.process.test.ts", "export const ok = true;"],
    ["src/commands-routing/pick.ts", "export const pick = 1;"],
    ["src/commands-routing/pick.process.test.ts", "export const ok = true;"],
    ["src/slice-router/slice-a.ts", "export const a = 1;"],
    ["src/slice-router/must-answer.process.test.ts", "export const ok = true;"],
    ["src/top.ts", "export const top = 1;"],
    ["src/top.process.test.ts", "export const ok = true;"],
    ["tooling/area/helper.ts", "export const h = 1;"],
    ["tooling/area/helper.process.test.ts", "export const ok = true;"],
    ["tooling/top.ts", "export const t = 1;"],
    ["tooling/top.process.test.ts", "export const ok = true;"],
    ["tooling/spawned-url.ts", "export const s = 1;"],
    ["tooling/spawned-join.ts", "export const j = 1;"],
    ["tooling/spawned-root-url.ts", "export const ru = 1;"],
    ["tooling/spawned-root-pathname.ts", "export const rp = 1;"],
    ["tooling/spawned-root-dirname.ts", "export const rd = 1;"],
    [
      "src/other/url-consumer.process.test.ts",
      'export const u = fileURLToPath(new URL("../../tooling/spawned-url.ts", import.meta.url));',
    ],
    [
      "src/other/join-consumer.process.test.ts",
      'export const p = path.resolve(import.meta.dirname, "..", "..", "tooling/spawned-join.ts");',
    ],
    [
      "src/other/root-url-consumer.process.test.ts",
      'const eng = fileURLToPath(new URL("../..", import.meta.url));\nexport const p = join(eng, "tooling", "spawned-root-url.ts");',
    ],
    [
      "src/other/root-pathname-consumer.process.test.ts",
      'const eng = new URL("../..", import.meta.url).pathname;\nexport const p = resolve(eng, "tooling/spawned-root-pathname.ts");',
    ],
    [
      "src/other/root-dirname-consumer.process.test.ts",
      'const eng = path.resolve(import.meta.dirname, "..", "..");\nexport const p = join(eng, "tooling", "spawned-root-dirname.ts");',
    ],
  ]);
  const allFiles = [...sources.keys()].sort();
  const readSource = (file: string) => sources.get(file) ?? "";
  const weights = new Map<string, number>();

  const fromLeaf = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/src/alpha/leaf.ts"],
    allFiles,
    readSource,
    weights,
  });
  assert.deepEqual(fromLeaf.files, [
    "src/alpha/subprocess.process.test.ts",
    "src/gamma/far.process.test.ts",
  ]);
  assert.equal(fromLeaf.files.includes(MUST_ANSWER_TEST), false);

  const fromCmd = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/src/commands/demo/sub.ts"],
    allFiles,
    readSource,
    weights,
  });
  assert.deepEqual(fromCmd.files, ["src/commands/demo/sub.process.test.ts", MUST_ANSWER_TEST]);

  const fromCmdsArea = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/src/commands-routing/pick.ts"],
    allFiles,
    readSource,
    weights,
  });
  assert.deepEqual(fromCmdsArea.files, [
    "src/commands-routing/pick.process.test.ts",
    MUST_ANSWER_TEST,
  ]);

  const fromSliceRouter = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/src/slice-router/slice-a.ts"],
    allFiles,
    readSource,
    weights,
  });
  assert.deepEqual(fromSliceRouter.files, [MUST_ANSWER_TEST]);

  const fromTopSrc = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/src/top.ts"],
    allFiles,
    readSource,
    weights,
  });
  assert.deepEqual(fromTopSrc.files, ["src/top.process.test.ts"]);

  const fromToolingArea = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/tooling/area/helper.ts"],
    allFiles,
    readSource,
    weights,
  });
  assert.deepEqual(fromToolingArea.files, ["tooling/area/helper.process.test.ts"]);

  const fromTopTooling = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/tooling/top.ts"],
    allFiles,
    readSource,
    weights,
  });
  assert.deepEqual(fromTopTooling.files, ["tooling/top.process.test.ts"]);

  const fromUrlSpawn = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/tooling/spawned-url.ts"],
    allFiles,
    readSource,
    weights,
  });
  assert.deepEqual(fromUrlSpawn.files, [
    "src/other/url-consumer.process.test.ts",
    "tooling/top.process.test.ts",
  ]);

  const fromJoinSpawn = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/tooling/spawned-join.ts"],
    allFiles,
    readSource,
    weights,
  });
  assert.deepEqual(fromJoinSpawn.files, [
    "src/other/join-consumer.process.test.ts",
    "tooling/top.process.test.ts",
  ]);

  for (const [probe, consumer] of [
    ["engine/tooling/spawned-root-url.ts", "src/other/root-url-consumer.process.test.ts"],
    ["engine/tooling/spawned-root-pathname.ts", "src/other/root-pathname-consumer.process.test.ts"],
    ["engine/tooling/spawned-root-dirname.ts", "src/other/root-dirname-consumer.process.test.ts"],
  ] as const) {
    const res = selectProcessTests({
      event: "pull_request",
      changedPaths: [probe],
      allFiles,
      readSource,
      weights,
    });
    assert.deepEqual(res.files, [consumer, "tooling/top.process.test.ts"], probe);
  }
});

void test("computeShardPlan respects 0..8 shards and 1400s shard weight boundaries", () => {
  assert.equal(MAX_PROCESS_SHARDS, 8);
  assert.equal(TARGET_SHARD_WEIGHT, 1400);
  assert.equal(MAX_SHARD_WEIGHT_BUDGET, 2000);
  const weights = new Map<string, number>([
    ["a.process.test.ts", 1400],
    ["b.process.test.ts", 0.1],
    ["c.process.test.ts", 1399.9],
    ["d.process.test.ts", 0.1],
    ["e.process.test.ts", 1400],
    ["f.process.test.ts", 2800],
  ]);

  assert.deepEqual(computeShardPlan([], false, weights).shards, []);
  assert.deepEqual(computeShardPlan(["a.process.test.ts"], false, weights).shards, ["1/1"]);
  assert.deepEqual(
    computeShardPlan(["a.process.test.ts", "b.process.test.ts"], false, weights).shards,
    ["1/2", "2/2"],
  );
  assert.deepEqual(
    computeShardPlan(
      ["a.process.test.ts", "b.process.test.ts", "c.process.test.ts"],
      false,
      weights,
    ).shards,
    ["1/2", "2/2"],
  );
  assert.deepEqual(
    computeShardPlan(
      ["a.process.test.ts", "b.process.test.ts", "c.process.test.ts", "d.process.test.ts"],
      false,
      weights,
    ).shards,
    ["1/3", "2/3", "3/3"],
  );
  assert.deepEqual(
    computeShardPlan(
      [
        "a.process.test.ts",
        "b.process.test.ts",
        "c.process.test.ts",
        "d.process.test.ts",
        "e.process.test.ts",
        "f.process.test.ts",
      ],
      false,
      weights,
    ).shards,
    ["1/6", "2/6", "3/6", "4/6", "5/6", "6/6"],
  );
  assert.deepEqual(computeShardPlan(["f.process.test.ts"], false, weights).shards, ["1/1"]);
  const fiveFiles = Array.from({ length: 5 }, (_, i) => `s${i}.process.test.ts`);
  assert.deepEqual(
    computeShardPlan(fiveFiles, false, new Map(fiveFiles.map((f) => [f, 1300]))).shards,
    ["1/5", "2/5", "3/5", "4/5", "5/5"],
  );
  const nineFiles = Array.from({ length: 9 }, (_, i) => `p${i}.process.test.ts`);
  assert.deepEqual(
    computeShardPlan(nineFiles, false, new Map(nineFiles.map((f) => [f, 1400]))).shards,
    FULL_SHARDS,
  );
  assert.deepEqual(
    computeShardPlan(
      ["p1.process.test.ts", "p2.process.test.ts", "p3.process.test.ts", "p4.process.test.ts"],
      true,
      new Map(),
    ).shards,
    ["1/4", "2/4", "3/4", "4/4"],
  );
  assert.deepEqual(computeShardPlan(nineFiles, true, new Map()).shards, FULL_SHARDS);
});

void test("property: selected set is always a superset of process tests whose imports reach any changed file", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 3, max: 8 }),
      fc.integer({ min: 2, max: 6 }),
      fc.array(fc.tuple(fc.nat(20), fc.nat(20)), { maxLength: 24 }),
      fc.array(fc.nat(20), { minLength: 1, maxLength: 3 }),
      (moduleCount, testCount, rawEdges, rawChanged) => {
        const modules = Array.from({ length: moduleCount }, (_, i) => `src/area${i % 3}/m${i}.ts`);
        const tests = Array.from(
          { length: testCount },
          (_, i) => `src/area${(i + 1) % 3}/t${i}.process.test.ts`,
        );
        const allFiles = [...modules, ...tests].sort();
        const importsByFile = new Map<string, Set<string>>(allFiles.map((f) => [f, new Set()]));
        for (const [rawFrom, rawTo] of rawEdges) {
          const fromIdx = rawFrom % allFiles.length;
          const toIdx = rawTo % modules.length;
          const from = allFiles[fromIdx];
          const to = modules[toIdx];
          if (from === undefined || to === undefined || from === to) continue;
          if (!from.endsWith(".process.test.ts") && modules.indexOf(from) <= toIdx) continue;
          importsByFile.get(from)?.add(to);
        }
        const sources = new Map<string, string>();
        for (const [file, targets] of importsByFile) {
          const lines = [...targets].map((target, idx) => {
            const rel = posix.relative(posix.dirname(file), target);
            const spec = rel.startsWith(".") ? rel : `./${rel}`;
            return `import * as dep${idx} from "${spec}"; void dep${idx};`;
          });
          sources.set(file, lines.join("\n"));
        }
        const readSource = (file: string) => sources.get(file) ?? "";
        const changedRel = [
          ...new Set(
            rawChanged
              .map((i) => allFiles[i % allFiles.length])
              .filter((v): v is string => v !== undefined),
          ),
        ];
        const result = selectProcessTests({
          event: "pull_request",
          changedPaths: changedRel.map((file) => `engine/${file}`),
          allFiles,
          readSource,
          weights: new Map(),
        });
        const selectedSet = new Set(result.files);
        const fileSet = new Set(allFiles);
        for (const procTest of tests) {
          const reached = forwardReachable(procTest, fileSet, readSource);
          if (changedRel.some((changed) => reached.has(changed))) {
            assert.ok(
              selectedSet.has(procTest),
              `${procTest} imports one of ${changedRel.join(",")}`,
            );
          }
        }
      },
    ),
    { numRuns: 100 },
  );
});

void test("real-repo property: selected set contains every real process test whose forward imports reach the changed file", () => {
  const fullRef = selectReal({ event: "merge_group" });
  const probes = [
    "src/commands/review/read-journal.ts",
    "src/outcomes/fit.ts",
    "tooling/parity/twin/replay.ts",
  ];
  for (const probe of probes) {
    const result = selectReal({
      event: "pull_request",
      changedPaths: [`engine/${probe}`],
    });
    const selected = new Set(result.files);
    for (const procTest of fullRef.files) {
      const directImports = extractRelativeImports(readRealSource(procTest), procTest).map((spec) =>
        posix.normalize(posix.join(posix.dirname(procTest), spec)),
      );
      if (directImports.includes(probe)) {
        assert.ok(selected.has(procTest), `${procTest} directly imports ${probe}`);
      }
    }
  }
});

const engineSources = () =>
  new Set(
    globSync("{src,tooling}/**/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx}", {
      cwd: ENGINE_ROOT,
      exclude: ["**/node_modules/**"],
    }),
  );

function selectWith(sources: ReadonlyMap<string, string>, files: Iterable<string>) {
  const allFiles = [...new Set([...sources.keys(), ...files])].sort();
  const readSource = (path: string) =>
    sources.get(path) ??
    (path.endsWith(".test.ts") ? "" : readFileSync(join(ENGINE_ROOT, path), "utf8"));
  return (changed: string) =>
    selectProcessTests({ event: "pull_request", changedPaths: [changed], allFiles, readSource });
}

void test("a change to any input of the test runner selects every process test", () => {
  const runner = "tooling/run-tests.ts";
  const every = selectProcessTests({ event: "merge_group", repoRoot: REPO_ROOT }).files;
  const inputs = forwardReachable(runner, engineSources(), (path) =>
    readFileSync(join(ENGINE_ROOT, path), "utf8"),
  );
  inputs.delete(runner);
  assert.ok(inputs.size > 0);

  const outsiders = new Map([
    ["tooling/synthetic-importer.ts", 'import "./run-tests.ts";\n'],
    ["tooling/run-tests-synthetic.ts", ""],
    ["src/commands/synthetic/leaf.ts", ""],
  ]);
  const select = selectWith(outsiders, [runner, ...inputs, ...every]);
  const partial = [...inputs].filter((path) => {
    const { full, files, shards, reason } = select(`engine/${path}`);
    return !(
      full &&
      files.length === every.length &&
      shards.length === MAX_PROCESS_SHARDS &&
      reason === `input of ${runner}`
    );
  });
  assert.deepEqual(partial, []);
  for (const path of outsiders.keys()) assert.equal(select(`engine/${path}`).full, false, path);
  assert.deepEqual(select("docs/synthetic.md").files, []);
});

void test("a change to any input of the native build selects the test of the native_build list", () => {
  const listTest = "tooling/engine-source-hash-selection.process.test.ts";
  const every = selectProcessTests({ event: "merge_group", repoRoot: REPO_ROOT }).files;
  assert.ok(every.includes(listTest));

  const leaf = "src/commands/synthetic/leaf.ts";
  const leafTest = "src/commands/synthetic/leaf.process.test.ts";
  const added = "tooling/synthetic/added.ts";
  const outside = new Map([
    [leaf, ""],
    [leafTest, ""],
    [added, ""],
  ]);
  const sources = engineSources();
  const read = (path: string) => readFileSync(join(ENGINE_ROOT, path), "utf8");
  for (const entry of ["tooling/native-build.ts", "tooling/build-node-bundle.ts"]) {
    const inputs = forwardReachable(entry, sources, read);
    assert.ok(inputs.size > 1, entry);
    const select = selectWith(outside, [listTest, ...inputs]);
    for (const input of inputs) {
      const { full, files } = select(`engine/${input}`);
      assert.deepEqual({ full, files }, { full: false, files: [listTest] }, input);
    }
    assert.deepEqual(select(`engine/${added}`).files, []);
    assert.deepEqual(select(`engine/${leaf}`).files, [leafTest]);

    const importing = new Map([...outside, [entry, 'import "./synthetic/added.ts";\n']]);
    assert.deepEqual(selectWith(importing, [listTest])(`engine/${added}`).files, [listTest]);
    assert.deepEqual(selectWith(importing, [])(`engine/${added}`).files, []);
  }
});

void test("workflow and timing inputs select only their process coverage", () => {
  for (const [path, expected] of [
    [".github/workflows/native-engine.yml", "tooling/engine-source-hash-selection.process.test.ts"],
    [
      "engine/tooling/test-timing/process-weights.json",
      "tooling/select-process-tests.process.test.ts",
    ],
  ] as const) {
    const result = selectReal({ event: "pull_request", changedPaths: [path] });
    assert.equal(result.full, false, path);
    assert.deepEqual(result.files, [expected], path);
  }
  const ignored = selectReal({
    event: "pull_request",
    changedPaths: [".swarmready/config-ratchet/example.json"],
  });
  assert.equal(ignored.full, false);
  assert.deepEqual(ignored.files, []);
});

void test("shard budget advisory reports only an exceeded budget without blocking selection", () => {
  const files = ["src/area/a.process.test.ts", "src/area/b.process.test.ts"];
  const within = new Map(files.map((file) => [file, MAX_SHARD_WEIGHT_BUDGET]));
  const over = new Map(files.map((file) => [file, MAX_SHARD_WEIGHT_BUDGET + 1]));
  const plan = computeShardPlan(files, true, within);
  assert.equal(budgetAdvisory(files, plan.shards, plan.totalWeight, within), undefined);
  const result = selectProcessTests({ event: "merge_group", allFiles: files, weights: over });
  assert.deepEqual(result.shards, ["1/2", "2/2"]);
  assert.equal(
    result.budgetAdvisory,
    "maxShardWeight=2001s exceeds MAX_SHARD_WEIGHT_BUDGET=2000s; shards=2 totalWeight=4002s",
  );
});
