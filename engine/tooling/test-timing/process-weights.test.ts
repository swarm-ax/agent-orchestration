import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { scratchRoot } from "../scratch-root.ts";
import {
  WEIGHTS_FRAGMENT_PREFIX,
  loadProcessWeights,
  parseWeightFragment,
} from "./process-weights.ts";
import {
  computeRefreshedWeights,
  findAbsorbedFragments,
  parseDurationLines,
  writeFileAtomic,
} from "./refresh-weights.ts";

function makeTimingDir(
  t: test.TestContext,
  snapshot: Record<string, number>,
  fragments?: Record<string, string>,
): string {
  const dir = mkdtempSync(join(scratchRoot(), "ao-process-weights-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "process-weights.json"), JSON.stringify(snapshot, null, 2));
  if (fragments !== undefined) {
    const weightsDir = join(dir, "weights.d");
    mkdirSync(weightsDir, { recursive: true });
    for (const [name, content] of Object.entries(fragments)) {
      writeFileSync(join(weightsDir, name), content);
    }
  }
  return dir;
}

void test("parseWeightFragment accepts positive finite mappings and rejects invalid shapes and keys", () => {
  assert.equal(WEIGHTS_FRAGMENT_PREFIX, "engine/tooling/test-timing/weights.d/");
  const parsed = parseWeightFragment(
    JSON.stringify({
      "src/a.process.test.ts": 12.5,
      "tooling/b.perf.test.ts": 0.1,
    }),
    "test.json",
  );
  assert.deepEqual(
    [...parsed],
    [
      ["src/a.process.test.ts", 12.5],
      ["tooling/b.perf.test.ts", 0.1],
    ],
  );

  for (const bad of [
    "{not json",
    "null",
    "[]",
    '"string"',
    "42",
    '{"": 1}',
    '{"   ": 1}',
    '{" src/a.process.test.ts": 1}',
    '{"src/a.process.test.ts ": 1}',
    '{"/abs.process.test.ts": 1}',
    '{"./src/a.process.test.ts": 1}',
    '{"src\\\\a.process.test.ts": 1}',
    '{"src/../escape.process.test.ts": 1}',
    '{"../escape.process.test.ts": 1}',
    '{"src/a..b.process.test.ts": 1}',
    '{"src/a.process.test.ts": 0}',
    '{"src/a.process.test.ts": -2}',
    '{"src/a.process.test.ts": "12"}',
    '{"src/a.process.test.ts": null}',
    '{"src/a.process.test.ts": true}',
    '{"src/a.process.test.ts": -1, "src/a.process.test.ts": 95}',
    '{"src/a.process.test.ts": 10, "src/a.process.test.ts": 20}',
    '{"src/a.process.test.ts": 10, "src/\\u0061.process.test.ts": 20}',
  ]) {
    assert.throws(() => parseWeightFragment(bad, "bad.json"), bad);
  }
});

void test("loadProcessWeights tolerates missing weights.d, merges sorted fragments, overrides snapshot, and rejects duplicates", (t) => {
  const withoutFragments = makeTimingDir(t, {
    "src/a.process.test.ts": 10,
    "src/b.process.test.ts": 20,
  });
  const baseLoaded = loadProcessWeights(withoutFragments);
  assert.deepEqual(
    [...baseLoaded.weights],
    [
      ["src/a.process.test.ts", 10],
      ["src/b.process.test.ts", 20],
    ],
  );
  assert.deepEqual([...baseLoaded.snapshot], [...baseLoaded.weights]);
  assert.equal(baseLoaded.fragments.size, 0);

  const withFragments = makeTimingDir(
    t,
    {
      "src/a.process.test.ts": 10,
      "src/b.process.test.ts": 20,
    },
    {
      "z-extra.json": JSON.stringify({ "src/c.process.test.ts": 95.2 }),
      "a-override.json": JSON.stringify({ "src/b.process.test.ts": 88.5 }),
    },
  );
  const merged = loadProcessWeights(withFragments);
  assert.deepEqual(
    [...merged.snapshot],
    [
      ["src/a.process.test.ts", 10],
      ["src/b.process.test.ts", 20],
    ],
  );
  assert.deepEqual([...merged.fragments.keys()], ["a-override.json", "z-extra.json"]);
  assert.equal(merged.weights.get("src/a.process.test.ts"), 10);
  assert.equal(merged.weights.get("src/b.process.test.ts"), 88.5);
  assert.equal(merged.weights.get("src/c.process.test.ts"), 95.2);

  const duplicateDir = makeTimingDir(
    t,
    { "src/a.process.test.ts": 10 },
    {
      "first.json": JSON.stringify({ "src/shared.process.test.ts": 70 }),
      "second.json": JSON.stringify({ "src/shared.process.test.ts": 75 }),
    },
  );
  assert.throws(
    () => loadProcessWeights(duplicateDir),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /src\/shared\.process\.test\.ts/u);
      assert.match(error.message, /first\.json/u);
      assert.match(error.message, /second\.json/u);
      return true;
    },
  );

  const invalidFragmentDir = makeTimingDir(
    t,
    { "src/a.process.test.ts": 10 },
    {
      "broken.json": JSON.stringify({ "src/x.process.test.ts": -1 }),
    },
  );
  assert.throws(() => loadProcessWeights(invalidFragmentDir), /broken\.json/u);

  const disallowedDir = makeTimingDir(
    t,
    { "src/a.process.test.ts": 10 },
    {
      "native.json": JSON.stringify({ "src/core/policy-native.process.test.ts": 90 }),
    },
  );
  assert.throws(
    () =>
      loadProcessWeights(disallowedDir, {
        isAllowedKey: (key) => key !== "src/core/policy-native.process.test.ts",
      }),
    /src\/core\/policy-native\.process\.test\.ts/u,
  );

  const nonJsonDir = makeTimingDir(
    t,
    { "src/a.process.test.ts": 10 },
    { "notes.txt": "unexpected" },
  );
  assert.throws(() => loadProcessWeights(nonJsonDir), /notes\.txt/u);

  const subdirDir = makeTimingDir(t, { "src/a.process.test.ts": 10 }, {});
  mkdirSync(join(subdirDir, "weights.d", "nested.json"));
  assert.throws(() => loadProcessWeights(subdirDir), /nested\.json/u);

  const symlinkDir = makeTimingDir(t, { "src/a.process.test.ts": 10 }, {});
  const targetFile = join(symlinkDir, "outside.json");
  writeFileSync(targetFile, JSON.stringify({ "src/b.process.test.ts": 80 }));
  symlinkSync(targetFile, join(symlinkDir, "weights.d", "link.json"));
  assert.throws(() => loadProcessWeights(symlinkDir), /link\.json/u);
});

void test("writeFileAtomic preserves original content and cleans temp files on failure", (t) => {
  const dir = mkdtempSync(join(scratchRoot(), "ao-atomic-weights-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const targetPath = join(dir, "process-weights.json");
  const original = '{\n  "src/a.process.test.ts": 10.0\n}\n';
  writeFileSync(targetPath, original, "utf8");

  assert.throws(
    () =>
      writeFileAtomic(targetPath, '{"src/a.process.test.ts": 20}\n', (tmpPath) => {
        writeFileSync(tmpPath, '{"src/a.process.test', "utf8");
        throw new Error("disk full");
      }),
    /disk full/u,
  );
  assert.equal(readFileSync(targetPath, "utf8"), original);
  assert.deepEqual(readdirSync(dir), ["process-weights.json"]);

  const updated = '{\n  "src/a.process.test.ts": 20.5\n}\n';
  writeFileAtomic(targetPath, updated);
  assert.equal(readFileSync(targetPath, "utf8"), updated);
  assert.deepEqual(readdirSync(dir), ["process-weights.json"]);
});

void test("parseDurationLines, computeRefreshedWeights, and findAbsorbedFragments handle medians, pruning, preservation, and compaction", () => {
  const logText = [
    "ts-process (1/4)\tRun process tests\t2026-12-29T04:00:00.0000000Z process-file-duration src/odd.process.test.ts 1000ms",
    "process-file-duration src/odd.process.test.ts 3500ms",
    "ts-process (2/4)\tRun process tests\t2026-12-29T04:00:01.0000000Z process-file-duration src/odd.process.test.ts 2240ms",
    "ts-process (3/4)\tRun process tests\t2026-12-29T04:00:02.0000000Z process-file-duration src/even.process.test.ts 1000ms",
    "ts-process (4/4)\tRun process tests\t2026-12-29T04:00:03.0000000Z process-file-duration src/even.process.test.ts 1500ms",
    "process-file-duration src/tiny.process.test.ts 12ms",
    "process-file-duration src/deleted.process.test.ts 9000ms",
    "unrelated log line process-file-duration not-a-number abcms",
  ].join("\r\n");

  const observed = parseDurationLines(logText);
  assert.deepEqual(observed.get("src/odd.process.test.ts"), [1000, 3500, 2240]);
  assert.deepEqual(observed.get("src/even.process.test.ts"), [1000, 1500]);
  assert.deepEqual(observed.get("src/tiny.process.test.ts"), [12]);
  assert.deepEqual(observed.get("src/deleted.process.test.ts"), [9000]);
  assert.equal(observed.has("not-a-number"), false);

  const existingFiles = new Set([
    "src/odd.process.test.ts",
    "src/even.process.test.ts",
    "src/tiny.process.test.ts",
    "src/keep.process.test.ts",
  ]);
  const refreshed = computeRefreshedWeights({
    observed,
    snapshot: new Map([
      ["src/keep.process.test.ts", 42.3],
      ["src/stale.process.test.ts", 9.9],
      ["src/odd.process.test.ts", 99],
    ]),
    existingFiles,
  });

  assert.deepEqual(Object.keys(refreshed), [
    "src/even.process.test.ts",
    "src/keep.process.test.ts",
    "src/odd.process.test.ts",
    "src/tiny.process.test.ts",
  ]);
  assert.deepEqual(refreshed, {
    "src/even.process.test.ts": 1.3,
    "src/keep.process.test.ts": 42.3,
    "src/odd.process.test.ts": 2.2,
    "src/tiny.process.test.ts": 0.1,
  });

  const observedWithEmpty = new Map<string, readonly number[]>([
    ...observed,
    ["src/keep.process.test.ts", []],
  ]);
  const absorbed = findAbsorbedFragments({
    fragments: new Map([
      [
        "absorbed.json",
        new Map([
          ["src/odd.process.test.ts", 5],
          ["src/even.process.test.ts", 6],
        ]),
      ],
      ["override-unmeasured.json", new Map([["src/keep.process.test.ts", 243]])],
      [
        "partial.json",
        new Map([
          ["src/odd.process.test.ts", 5],
          ["src/keep.process.test.ts", 243],
        ]),
      ],
      ["deleted-only.json", new Map([["src/removed.process.test.ts", 75]])],
      [
        "observed-and-deleted.json",
        new Map([
          ["src/tiny.process.test.ts", 1],
          ["src/removed.process.test.ts", 75],
        ]),
      ],
      ["empty.json", new Map()],
      ["a-absorbed.json", new Map([["src/tiny.process.test.ts", 1]])],
    ]),
    observed: observedWithEmpty,
    existingFiles,
  });
  assert.deepEqual(absorbed, [
    "a-absorbed.json",
    "absorbed.json",
    "deleted-only.json",
    "observed-and-deleted.json",
  ]);
});
