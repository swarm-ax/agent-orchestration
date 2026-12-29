import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, delimiter, join } from "node:path";
import { test } from "node:test";

import {
  DEFAULT_PROCESS_WEIGHT,
  EXCLUSIVE_TESTS,
  fileTimeoutMs,
  isProcessGroupTest,
  NATIVE_TESTS,
  processShard,
  processWeights,
  selectTestGroups,
  warnMissingProcessWeights,
} from "../run-tests.ts";
import { scratchRoot } from "../scratch-root.ts";
import { selectProcessTests } from "../select-process-tests.ts";
import { loadProcessWeights } from "../test-timing/process-weights.ts";

const runner = join(import.meta.dirname, "../run-tests.ts");
const engineRoot = join(import.meta.dirname, "../..");

void test("per-file deadlines use three times the weight with a 180 second minimum", (t) => {
  const file = "weighted.process.test.ts";
  t.after(() => processWeights.delete(file));
  assert.equal(fileTimeoutMs(file), 180_000);
  processWeights.set(file, 60);
  assert.equal(fileTimeoutMs(file), 180_000);
  processWeights.set(file, 75.5);
  assert.equal(fileTimeoutMs(file), 226_500);
  assert.equal(fileTimeoutMs("./" + file), 226_500);
  assert.equal(fileTimeoutMs(join(engineRoot, file)), 226_500);
  const cliWeight = processWeights.get("src/cli.process.test.ts") ?? 0;
  const expectedCliTimeout = Math.max(180_000, Math.ceil(3_000 * cliWeight));
  assert.ok(expectedCliTimeout > 180_000);
  assert.equal(fileTimeoutMs("./src/cli.process.test.ts"), expectedCliTimeout);
  assert.equal(fileTimeoutMs(join(engineRoot, "src/cli.process.test.ts")), expectedCliTimeout);
  const linkDir = mkdtempSync(join(scratchRoot(), "ao-runner-symlink-"));
  t.after(() => rmSync(linkDir, { recursive: true, force: true }));
  const linkedEngine = join(linkDir, "engine-link");
  symlinkSync(engineRoot, linkedEngine);
  const linkedFile = join(linkDir, "cli-link.process.test.ts");
  symlinkSync(join(engineRoot, "src/cli.process.test.ts"), linkedFile);
  assert.equal(fileTimeoutMs(join(linkedEngine, "src/cli.process.test.ts")), expectedCliTimeout);
  assert.equal(fileTimeoutMs(linkedFile), expectedCliTimeout);
});

void test("warns once for at least 30 unweighted process files", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const missing = Array.from({ length: 30 }, (_, index) => `missing-${index}.process.test.ts`);
  const weighted = [...processWeights.keys()].slice(0, 2);
  warnMissingProcessWeights([...missing.slice(1), ...weighted]);
  assert.equal(warn.mock.callCount(), 0);
  warnMissingProcessWeights([...missing, ...weighted]);
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(warn.mock.calls[0]?.arguments, [
    "warning: 30 process files lack weights in tooling/test-timing/process-weights.json",
  ]);
});

function assertProcessWeightHealth(options: {
  snapshot: ReadonlyMap<string, number>;
  fragments: ReadonlyMap<string, ReadonlyMap<string, number>>;
  existing: ReadonlySet<string>;
  eligible: ReadonlySet<string>;
}): void {
  const maxStaleSnapshot = Math.max(25, Math.ceil(options.eligible.size * 0.05));
  const staleSnapshot = [...options.snapshot.keys()].filter((file) => !options.existing.has(file));
  assert.ok(
    staleSnapshot.length <= maxStaleSnapshot,
    `Base snapshot has ${staleSnapshot.length} stale keys (limit ${maxStaleSnapshot}). ` +
      `Run \`node engine/tooling/test-timing/refresh-weights.ts\` to prune stale keys: ${staleSnapshot.join(", ")}`,
  );
  const invalidSnapshot = [...options.snapshot].filter(
    ([, weight]) => !Number.isFinite(weight) || weight <= 0,
  );
  assert.deepEqual(invalidSnapshot, [], "Process weights must be positive finite numbers");
  const seenFragmentKeys = new Map<string, string>();
  for (const [name, entries] of options.fragments) {
    const disallowedFragment = [...entries.keys()].filter((file) => !options.eligible.has(file));
    assert.deepEqual(
      disallowedFragment,
      [],
      `Remove non-eligible or stale keys from weights.d/${name}: ${disallowedFragment.join(", ")}`,
    );
    const invalidFragment = [...entries].filter(
      ([, weight]) => !Number.isFinite(weight) || weight <= 0,
    );
    assert.deepEqual(
      invalidFragment,
      [],
      `weights.d/${name} weights must be positive finite numbers`,
    );
    for (const key of entries.keys()) {
      const previous = seenFragmentKeys.get(key);
      assert.equal(
        previous,
        undefined,
        `Duplicate process weight key "${key}" in weights.d/${previous} and weights.d/${name}`,
      );
      seenFragmentKeys.set(key, name);
    }
  }
}

void test("snapshot stale drift is bounded while fragment stale, disallowed, and excess drift fail", () => {
  const existing = new Set([
    "src/a.process.test.ts",
    "src/core/policy-native.process.test.ts",
    "src/daemon.process.test.ts",
    "src/unit.test.ts",
  ]);
  const eligible = new Set([
    "src/a.process.test.ts",
    ...Array.from({ length: 99 }, (_, i) => `src/ok-${i}.process.test.ts`),
  ]);
  const withinTolerance = new Map<string, number>(
    Array.from({ length: 25 }, (_, i) => [`src/stale-${i}.process.test.ts`, 1]),
  );
  assert.doesNotThrow(() =>
    assertProcessWeightHealth({
      snapshot: withinTolerance,
      fragments: new Map(),
      existing,
      eligible,
    }),
  );

  const overTolerance = new Map(withinTolerance);
  overTolerance.set("src/stale-25.process.test.ts", 1);
  assert.throws(
    () =>
      assertProcessWeightHealth({
        snapshot: overTolerance,
        fragments: new Map(),
        existing,
        eligible,
      }),
    /refresh-weights\.ts/u,
  );

  for (const [name, key] of [
    ["stale.json", "src/deleted.process.test.ts"],
    ["native.json", "src/core/policy-native.process.test.ts"],
    ["exclusive.json", "src/daemon.process.test.ts"],
    ["unit.json", "src/unit.test.ts"],
  ] as const) {
    assert.throws(
      () =>
        assertProcessWeightHealth({
          snapshot: new Map([["src/a.process.test.ts", 1]]),
          fragments: new Map([[name, new Map([[key, 70]])]]),
          existing,
          eligible,
        }),
      new RegExp(`weights\\.d/${name.replace(".", "\\.")}`, "u"),
    );
  }
});

void test("the four, eight and twelve process shards cover and balance the eligible tests", () => {
  const files = globSync("**/*.test.ts", {
    cwd: engineRoot,
    exclude: ["**/node_modules/**"],
  })
    .filter((file) => isProcessGroupTest(file))
    .sort();
  const existing = new Set(files);
  const loaded = loadProcessWeights(join(engineRoot, "tooling/test-timing"), {
    disallowedKeys: new Set([...NATIVE_TESTS, ...EXCLUSIVE_TESTS]),
  });
  // The native and exclusive groups run separately and do not need shard weights.
  const eligible = files.filter((file) => !NATIVE_TESTS.has(file) && !EXCLUSIVE_TESTS.has(file));
  assertProcessWeightHealth({
    snapshot: loaded.snapshot,
    fragments: loaded.fragments,
    existing,
    eligible: new Set(eligible),
  });
  const missing = eligible.filter((file) => !processWeights.has(file));
  assert.ok(
    missing.length <= eligible.length * 0.15,
    `More than 15% of process files are unweighted (${missing.length}/${eligible.length}). ` +
      "For several recent successful TypeScript merge-group runs, run " +
      "`gh run view <run-id> --log | rg '^ts-process .*process-file-duration .* [0-9]+ms$'` " +
      "and update engine/tooling/test-timing/process-weights.json with per-file medians in seconds. " +
      `Unweighted files: ${missing.join(", ")}`,
  );
  for (const shardCount of [4, 8, 12]) {
    const shards = Array.from({ length: shardCount }, (_, index) =>
      processShard(eligible, `${index + 1}/${shardCount}`),
    );
    assert.deepEqual(shards.flat().sort(), eligible);
    const counts = shards.map((shard) => shard.length);
    const maxCountSpread = Math.max(4, Math.ceil((eligible.length / shardCount) * 0.1));
    assert.ok(
      Math.max(...counts) - Math.min(...counts) <= maxCountSpread,
      `${shardCount}-shard files per shard (limit spread ${maxCountSpread}): ${counts.join(", ")}`,
    );

    const sums = shards.map((shardFiles) =>
      shardFiles.reduce(
        (sum, file) => sum + (processWeights.get(file) ?? DEFAULT_PROCESS_WEIGHT),
        0,
      ),
    );
    assert.ok(
      Math.max(...sums) - Math.min(...sums) <= 60,
      `${shardCount}-shard weights in seconds: ${sums.join(", ")}`,
    );
  }
});

void test("processShard breaks equal-weight ties by file count and keeps mixed weights balanced", (t) => {
  const tieWeights: Record<string, number> = {
    "tie-a.process.test.ts": 1,
    "tie-b.process.test.ts": 1,
    "tie-c.process.test.ts": 1,
    "tie-d.process.test.ts": 3,
    "tie-e.process.test.ts": 3,
    "tie-f.process.test.ts": 4,
  };
  const tieFiles = Object.keys(tieWeights).sort();
  const heavyFiles = [
    "heavy-0.process.test.ts",
    "heavy-1.process.test.ts",
    "heavy-2.process.test.ts",
  ];
  const fastFiles = Array.from({ length: 24 }, (_, i) => `fast-${i}.process.test.ts`);
  t.after(() => {
    for (const file of [...tieFiles, ...heavyFiles, ...fastFiles]) {
      processWeights.delete(file);
    }
  });

  for (const [file, weight] of Object.entries(tieWeights)) processWeights.set(file, weight);
  const tieShards = [processShard(tieFiles, "1/2"), processShard(tieFiles, "2/2")];
  assert.deepEqual(tieShards.flat().sort(), tieFiles);
  assert.deepEqual(
    tieShards.map((shard) => shard.length),
    [3, 3],
  );
  assert.deepEqual(
    tieShards.map((shard) =>
      shard.reduce((sum, file) => sum + (processWeights.get(file) ?? DEFAULT_PROCESS_WEIGHT), 0),
    ),
    [6, 7],
  );

  for (const file of heavyFiles) processWeights.set(file, 100);
  for (const file of fastFiles) processWeights.set(file, 10);
  const mixedFiles = [...heavyFiles, ...fastFiles].sort();
  const mixedShards = Array.from({ length: 8 }, (_, index) =>
    processShard(mixedFiles, `${index + 1}/8`),
  );
  assert.deepEqual(mixedShards.flat().sort(), mixedFiles);
  const mixedSums = mixedShards.map((shard) =>
    shard.reduce((sum, file) => sum + (processWeights.get(file) ?? DEFAULT_PROCESS_WEIGHT), 0),
  );
  assert.ok(
    Math.max(...mixedSums) - Math.min(...mixedSums) <= 60,
    `mixed-weight 8-shard weights: ${mixedSums.join(", ")}`,
  );
});

const preload = `
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (path, ...options) =>
  typeof path === "string" && path.endsWith("/cpu.max") ? "max 100000" : read(path, ...options);
os.availableParallelism = () => 8;
os.getPriority = () => 0;
os.setPriority = (_pid, priority) => console.log("nice", priority);
childProcess.spawnSync = (command, args) => {
  console.log(command, ...args);
  return { status: 0 };
};
syncBuiltinESMExports();
`;

void test("local test and lint defaults preserve CI commands and explicit concurrency", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  for (const file of ["sample.test.ts", "sample.process.test.ts"]) {
    writeFileSync(join(cwd, file), 'import { test } from "node:test"; test("sample", () => {});');
  }
  const run = (ci: string, override: string, ...args: string[]) =>
    execFileSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, runner, ...args],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_TEST_CONTEXT: undefined,
          CI: ci,
          AO_ENGINE_TEST_CONCURRENCY: override,
        },
      },
    );

  const ci = run("true", "");
  assert.match(ci, /unit tests \(1 files, concurrency 8\)/u);
  assert.match(ci, /process tests \(1 files, concurrency 4\)/u);
  assert.doesNotMatch(ci, /nice 10/u);
  const local = run("", "");
  assert.match(local, /nice 10/u);
  assert.match(local, /unit tests \(1 files, concurrency 4\)/u);
  assert.match(local, /process tests \(1 files, concurrency 2\)/u);
  const override = run("", "6");
  assert.match(override, /unit tests \(1 files, concurrency 6\)/u);
  assert.match(override, /process tests \(1 files, concurrency 6\)/u);
  assert.equal(run("true", "", "--lint"), "oxlint --deny-warnings .\n");
  assert.equal(run("", "", "--lint"), "nice 10\noxlint --deny-warnings --threads=4 .\n");
});

void test("the ledger burst waits for the other files in its shard", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-burst-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  const burst = "src/commands/ledger/burst-128.process.test.ts";
  mkdirSync(join(cwd, "src/commands/ledger"), { recursive: true });
  writeFileSync(
    join(cwd, burst),
    `import assert from "node:assert/strict";
     import { existsSync } from "node:fs";
     assert.ok(existsSync("first.done") && existsSync("second.done"));`,
  );
  for (const name of ["first", "second"])
    writeFileSync(
      join(cwd, name + ".process.test.ts"),
      `import { writeFileSync } from "node:fs";
       writeFileSync(${JSON.stringify(name + ".done")}, "");`,
    );
  const output = execFileSync(process.execPath, [runner, "--group", "process", "--shard", "1/1"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, AO_ENGINE_TEST_CONCURRENCY: "2" },
  });
  const files = [...output.matchAll(/^process-file-duration (\S+) \d+ms$/gmu)].map(
    (match) => match[1],
  );
  assert.deepEqual(
    new Set(files.slice(0, 2)),
    new Set(["first.process.test.ts", "second.process.test.ts"]),
  );
  assert.equal(files[2], burst);
});

void test("the bridge, process and exclusive tests omit the engine CLI shim directory", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-path-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const engineBin = join(engineRoot, "node_modules", ".bin");
  mkdirSync(join(cwd, "src"));
  for (const file of ["path.process.test.ts", "src/daemon.process.test.ts"])
    writeFileSync(join(cwd, file), "console.log('child PATH', process.env.PATH);");
  const path = [engineBin, cwd].join(delimiter);
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [runner, ...args], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: path,
        NODE_TEST_CONTEXT: undefined,
        AO_ENGINE_TEST_CONCURRENCY: "1",
      },
    });
  assert.equal(run("--print-test-path"), cwd);
  for (const group of ["process", "exclusive"]) {
    const args = group === "process" ? ["--shard", "1/1"] : [];
    const output = run("--group", group, ...args);
    assert.ok(output.includes("child PATH " + cwd + "\n"), output);
  }
});

void test("references group excludes every native test while native still includes all of them", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-refs-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const writeReader = (rel: string) => {
    const full = join(cwd, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, 'export const doc = "references/example.md";\n');
  };
  for (const file of NATIVE_TESTS) writeReader(file);
  writeReader("unit-reader.test.ts");
  writeReader("process-reader.process.test.ts");
  writeReader("src/daemon.process.test.ts");

  const refGroups = new Map(
    selectTestGroups({ group: "references" }, cwd).map(([label, paths]) => [label, paths]),
  );
  assert.deepEqual(refGroups.get("references"), [
    "process-reader.process.test.ts",
    "unit-reader.test.ts",
  ]);
  assert.deepEqual(refGroups.get("references-exclusive"), ["src/daemon.process.test.ts"]);
  for (const paths of refGroups.values()) {
    for (const file of paths) {
      assert.equal(NATIVE_TESTS.has(file), false, `references must exclude native test ${file}`);
    }
  }

  const nativeGroups = selectTestGroups({ group: "native" }, cwd);
  assert.deepEqual(nativeGroups[0]?.[1], [...NATIVE_TESTS].sort());
  assert.deepEqual(selectTestGroups({ group: "unit" }, cwd)[0]?.[1], ["unit-reader.test.ts"]);
  assert.deepEqual(selectTestGroups({ group: "process", shard: "1/1" }, cwd)[0]?.[1], [
    "process-reader.process.test.ts",
  ]);
  assert.deepEqual(selectTestGroups({ group: "exclusive" }, cwd)[0]?.[1], [
    "src/daemon.process.test.ts",
  ]);

  const repoRefFiles = selectTestGroups({ group: "references" }, engineRoot).flatMap(
    ([, paths]) => paths,
  );
  assert.ok(repoRefFiles.length > 0);
  for (const file of repoRefFiles) {
    assert.equal(NATIVE_TESTS.has(file), false, `repo references must exclude ${file}`);
  }
  const repoNativeFiles = selectTestGroups({ group: "native" }, engineRoot)[0]?.[1];
  assert.deepEqual(repoNativeFiles, [...NATIVE_TESTS].sort());
});

void test("perf tests are excluded from unit and covered by process shards and selective CI", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-perf-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of ["sample.test.ts", "sample.process.test.ts", "sample.perf.test.ts"]) {
    writeFileSync(join(cwd, file), 'import { test } from "node:test"; test("sample", () => {});\n');
  }

  assert.deepEqual(selectTestGroups({ group: "unit" }, cwd)[0]?.[1], ["sample.test.ts"]);
  assert.deepEqual(selectTestGroups({ group: "process", shard: "1/1" }, cwd)[0]?.[1]?.sort(), [
    "sample.perf.test.ts",
    "sample.process.test.ts",
  ]);
  const defaultGroups = new Map(
    selectTestGroups({}, cwd).map(([label, paths]) => [label, [...paths].sort()]),
  );
  assert.deepEqual(defaultGroups.get("unit"), ["sample.test.ts"]);
  assert.deepEqual(defaultGroups.get("process"), ["sample.perf.test.ts", "sample.process.test.ts"]);

  const repoPerfFiles = globSync("**/*.perf.test.ts", {
    cwd: engineRoot,
    exclude: ["**/node_modules/**"],
  }).sort();
  assert.ok(repoPerfFiles.length > 0, "expected real *.perf.test.ts files in engine/");

  const repoUnitFiles = new Set(selectTestGroups({ group: "unit" }, engineRoot)[0]?.[1] ?? []);
  for (const file of repoPerfFiles) {
    assert.equal(repoUnitFiles.has(file), false, `unit group must exclude ${file}`);
  }

  const repoShardFiles = ["1/4", "2/4", "3/4", "4/4"].flatMap(
    (shard) => selectTestGroups({ group: "process", shard }, engineRoot)[0]?.[1] ?? [],
  );
  for (const file of repoPerfFiles) {
    assert.equal(
      repoShardFiles.filter((entry) => entry === file).length,
      1,
      `process shards must cover ${file} exactly once`,
    );
  }

  const repoRoot = join(engineRoot, "..");
  const fullSelection = selectProcessTests({ event: "merge_group", repoRoot });
  for (const file of repoPerfFiles) {
    assert.ok(fullSelection.files.includes(file), `full process selection must include ${file}`);
  }

  const perfOnly = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/src/commands-ledger/history-context.perf.test.ts"],
    repoRoot,
  });
  assert.equal(perfOnly.full, false);
  assert.deepEqual(perfOnly.files, ["src/commands-ledger/history-context.perf.test.ts"]);
  assert.deepEqual(perfOnly.shards, ["1/1"]);

  const perfImporter = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/src/commands/ledger/store.ts"],
    repoRoot,
  });
  assert.equal(perfImporter.full, false);
  assert.ok(
    perfImporter.files.includes("src/commands-ledger/ledger-check-pr2036-r1.perf.test.ts"),
    "cross-directory perf importer must be selected via reverse-import closure",
  );

  const withoutImportGraph = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/src/commands/ledger/store.ts"],
    readSource: () => "",
    repoRoot,
  });
  assert.equal(withoutImportGraph.full, false);
  assert.equal(
    withoutImportGraph.files.includes("src/commands-ledger/ledger-check-pr2036-r1.perf.test.ts"),
    false,
    "cross-directory perf test must not be selected by subtree rules alone",
  );
});

function runFocused(
  cwd: string,
  args: readonly string[],
  extraArgs: readonly string[] = [],
  extraEnv: NodeJS.ProcessEnv = {},
) {
  return spawnSync(process.execPath, [...extraArgs, runner, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      AO_VERIFY_SLOT: "0",
      AO_ENGINE_TEST_CONCURRENCY: "2",
      ...extraEnv,
    },
  });
}

void test("focused files run only the given files, exclude skipped tests from the count, and lower local priority", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-focused-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(cwd, "good-a.test.ts"),
    'import { test } from "node:test"; test("a1", () => {}); test("a2", () => {});\n',
  );
  writeFileSync(
    join(cwd, "good-b.test.ts"),
    'import { test } from "node:test"; test("b1", () => {}); test.skip("b2", () => {});\n',
  );
  const unselectedMarker = join(cwd, "unselected.ran");
  writeFileSync(
    join(cwd, "unselected.test.ts"),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(unselectedMarker)}, "ran"); throw new Error("must not run");\n`,
  );

  const multi = runFocused(cwd, ["good-a.test.ts", "good-b.test.ts"]);
  assert.equal(multi.status, 0, multi.stderr + multi.stdout);
  assert.equal(multi.stdout.trimEnd().split("\n").at(-1), "ran 3 tests in 2 files");
  assert.equal(existsSync(unselectedMarker), false);

  const dedup = runFocused(cwd, ["good-a.test.ts", "./good-a.test.ts"]);
  assert.equal(dedup.status, 0, dedup.stderr + dedup.stdout);
  assert.equal(dedup.stdout.trimEnd().split("\n").at(-1), "ran 2 tests in 1 files");
  assert.equal(existsSync(unselectedMarker), false);

  const priorityPreload = `
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
os.getPriority = () => 0;
os.setPriority = (_pid, priority) => console.log("nice", priority);
syncBuiltinESMExports();
`;
  const localPriority = runFocused(
    cwd,
    ["good-a.test.ts"],
    ["--import", `data:text/javascript,${encodeURIComponent(priorityPreload)}`],
    { CI: "", AO_ENGINE_TEST_CONCURRENCY: "" },
  );
  assert.equal(localPriority.status, 0, localPriority.stderr + localPriority.stdout);
  assert.match(localPriority.stdout, /nice 10/u);
  assert.equal(localPriority.stdout.trimEnd().split("\n").at(-1), "ran 2 tests in 1 files");
});

void test("focused files fail on empty files, empty suites, all-skipped files, load errors, and failing tests", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-focused-fail-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(cwd, "good-a.test.ts"),
    'import { test } from "node:test"; test("a", () => {});\n',
  );
  writeFileSync(
    join(cwd, "good-b.test.ts"),
    'import { test } from "node:test"; test("b", () => {});\n',
  );
  writeFileSync(join(cwd, "empty.test.ts"), "export const unused = 1;\n");
  writeFileSync(
    join(cwd, "empty-suite.test.ts"),
    'import { describe } from "node:test"; describe("empty", () => {});\n',
  );
  writeFileSync(
    join(cwd, "all-skipped.test.ts"),
    'import { test } from "node:test"; test("s1", { skip: true }, () => {}); test("s2", (ctx) => { ctx.skip(); });\n',
  );
  writeFileSync(join(cwd, "throw-load.test.ts"), 'throw new Error("load boom");\n');
  writeFileSync(
    join(cwd, "failing.test.ts"),
    'import assert from "node:assert/strict"; import { test } from "node:test"; test("boom", () => assert.fail("boom"));\n',
  );

  const empty = runFocused(cwd, ["empty.test.ts"]);
  assert.equal(empty.status, 1, empty.stdout + empty.stderr);
  assert.match(empty.stderr, /empty\.test\.ts: no tests found/u);

  const emptySuite = runFocused(cwd, ["empty-suite.test.ts"]);
  assert.equal(emptySuite.status, 1, emptySuite.stdout + emptySuite.stderr);
  assert.match(emptySuite.stderr, /empty-suite\.test\.ts: no tests found/u);

  const skipped = runFocused(cwd, ["all-skipped.test.ts"]);
  assert.equal(skipped.status, 1, skipped.stdout + skipped.stderr);
  assert.match(skipped.stderr, /all-skipped\.test\.ts: all 2 tests are skipped/u);

  const middleEmpty = runFocused(cwd, ["good-a.test.ts", "empty.test.ts", "good-b.test.ts"]);
  assert.equal(middleEmpty.status, 1, middleEmpty.stdout + middleEmpty.stderr);
  assert.match(middleEmpty.stderr, /empty\.test\.ts: no tests found/u);

  const middleSkipped = runFocused(cwd, [
    "good-a.test.ts",
    "all-skipped.test.ts",
    "good-b.test.ts",
  ]);
  assert.equal(middleSkipped.status, 1, middleSkipped.stdout + middleSkipped.stderr);
  assert.match(middleSkipped.stderr, /all-skipped\.test\.ts: all 2 tests are skipped/u);

  const loadErr = runFocused(cwd, ["throw-load.test.ts"]);
  assert.equal(loadErr.status, 1, loadErr.stdout + loadErr.stderr);
  assert.doesNotMatch(loadErr.stderr, /no tests found/u);

  const failing = runFocused(cwd, ["failing.test.ts"]);
  assert.equal(failing.status, 1, failing.stdout + failing.stderr);

  const case1Marker = join(cwd, "case1.ran");
  writeFileSync(
    join(cwd, "case1.test.ts"),
    `import { writeFileSync } from "node:fs"; import { test } from "node:test"; test("case1", () => writeFileSync(${JSON.stringify(case1Marker)}, "ran"));\n`,
  );
  writeFileSync(join(cwd, "case[1].test.ts"), "export const empty = 1;\n");
  writeFileSync(
    join(cwd, "case[2].test.ts"),
    'import { test } from "node:test"; test("literal bracket", () => {});\n',
  );
  const bracketEmpty = runFocused(cwd, ["case[1].test.ts"]);
  assert.equal(bracketEmpty.status, 1, bracketEmpty.stdout + bracketEmpty.stderr);
  assert.match(bracketEmpty.stderr, /case\[1\]\.test\.ts: no tests found/u);
  assert.equal(existsSync(case1Marker), false);
  const bracketPass = runFocused(cwd, ["case[2].test.ts"]);
  assert.equal(bracketPass.status, 0, bracketPass.stderr + bracketPass.stdout);
  assert.equal(bracketPass.stdout.trimEnd().split("\n").at(-1), "ran 1 tests in 1 files");
});

void test("focused files reject invalid paths and incompatible options", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-focused-args-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(cwd, "good.test.ts"),
    'import { test } from "node:test"; test("ok", () => {});\n',
  );
  writeFileSync(join(cwd, "helper.ts"), "export const x = 1;\n");
  writeFileSync(join(cwd, "files.txt"), "good.test.ts\n");
  mkdirSync(join(cwd, "folder"));
  mkdirSync(join(cwd, "dir.test.ts"));

  for (const [args, expected] of [
    [["missing.test.ts"], /Test file not found: missing\.test\.ts/u],
    [["folder"], /Not a file: folder/u],
    [["dir.test.ts"], /Not a file: dir\.test\.ts/u],
    [["helper.ts"], /Not a \.test\.ts file: helper\.ts/u],
    [["--group", "unit", "good.test.ts"], /--group cannot be combined with test files/u],
    [["--shard", "1/1", "good.test.ts"], /--shard cannot be combined with test files/u],
    [
      ["--files-file", "files.txt", "good.test.ts"],
      /--files-file cannot be combined with test files/u,
    ],
    [["--lint", "good.test.ts"], /--lint cannot be combined with test files/u],
    [
      ["--print-test-path", "good.test.ts"],
      /--print-test-path cannot be combined with test files/u,
    ],
    [["--pattern", "ok", "good.test.ts"], /Unknown option '--pattern'/u],
  ] as const) {
    const res = runFocused(cwd, args);
    assert.equal(
      res.status,
      1,
      `expected failure for ${args.join(" ")}: ${res.stdout}${res.stderr}`,
    );
    assert.match(res.stderr, expected);
  }
});
