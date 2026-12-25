import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAllShards,
  decideMergeGroupSelection,
  evaluateReplayRun,
  FALLBACK_SHARD_COUNT,
  FORCE_ALL_PREFIXES,
  formatReplayMarkdown,
  isHexSha,
  normalizeUnitShardName,
  parseMergeGroupBaseSha,
  parseSelectorPlan,
  shouldForceAllMergeGroupShards,
  summarizeReplay,
  type ReplayRunInput,
} from "./merge-group-unit-replay.ts";

const VALID_SHA = "eb26aa8718e1eadf148493e83da2a94bc09352d1";
const HEAD_SHA = "2bb1af859f99753a6d06c71e931a42231da02a18";

await test("parseMergeGroupBaseSha extracts 40-hex base SHA and rejects malformed branches", () => {
  assert.equal(parseMergeGroupBaseSha(`gh-readonly-queue/main/pr-1332-${VALID_SHA}`), VALID_SHA);
  assert.equal(parseMergeGroupBaseSha(`gh-readonly-queue/release/v1/pr-9-${VALID_SHA}`), VALID_SHA);
  assert.equal(parseMergeGroupBaseSha("main"), undefined);
  assert.equal(parseMergeGroupBaseSha("gh-readonly-queue/main/pr-1332-notasha"), undefined);
  assert.equal(isHexSha(VALID_SHA), true);
  assert.equal(isHexSha(VALID_SHA.toUpperCase()), false);
  assert.equal(isHexSha(undefined), false);
});

await test("shouldForceAllMergeGroupShards guards skills/, tools/, tests/, and .github/", () => {
  assert.deepEqual(FORCE_ALL_PREFIXES, ["skills/", "tools/", "tests/", ".github/"]);
  for (const guarded of [
    "skills/agent-orchestration/references/review.md",
    "./skills/agent-orchestration/SKILL.md",
    "tools/added-comments/engine/src/x.json",
    "tests/test_unit_shards.py",
    ".github/workflows/validate.yml",
  ]) {
    assert.equal(shouldForceAllMergeGroupShards([guarded]), true, guarded);
  }
  assert.equal(
    shouldForceAllMergeGroupShards([
      "engine/src/commands/review/entry-p4c.ts",
      "changes/part-618.md",
      "docs/design.md",
      "README.md",
    ]),
    false,
  );
});

await test("parseSelectorPlan validates counts, bounds, and uniqueness", () => {
  assert.deepEqual(parseSelectorPlan('{"count":3,"shards":["1/3","3/3"]}'), {
    count: 3,
    shards: ["1/3", "3/3"],
  });
  assert.deepEqual(parseSelectorPlan('{"count":31,"shards":[]}'), { count: 31, shards: [] });
  for (const invalid of [
    "not json",
    "[]",
    '{"count":0,"shards":[]}',
    '{"count":257,"shards":[]}',
    '{"count":3,"shards":["1/3","1/3"]}',
    '{"count":3,"shards":["4/3"]}',
    '{"count":3,"shards":["1/4"]}',
    '{"count":3,"shards":[1]}',
  ]) {
    assert.equal(parseSelectorPlan(invalid), undefined, invalid);
  }
});

await test("decideMergeGroupSelection fails closed to all shards on missing base, diff error, guarded prefix, or selector failure", () => {
  const full31 = { count: 31, shards: buildAllShards(31) };
  const subset = { count: 31, shards: ["1/31"] };

  const missingBase = decideMergeGroupSelection({
    baseSha: "",
    changedPaths: ["engine/src/mcp/ops.ts"],
    runSelector: (mode) => (mode === "all" ? full31 : subset),
  });
  assert.equal(missingBase.mode, "all");
  assert.equal(missingBase.reason, "missing-base");
  assert.equal(missingBase.shards.length, 31);

  const diffFailed = decideMergeGroupSelection({
    baseSha: VALID_SHA,
    changedPaths: undefined,
    runSelector: (mode) => (mode === "all" ? full31 : subset),
  });
  assert.equal(diffFailed.mode, "all");
  assert.equal(diffFailed.reason, "diff-failed");
  assert.equal(diffFailed.shards.length, 31);

  const skillsRef = decideMergeGroupSelection({
    baseSha: VALID_SHA,
    changedPaths: ["engine/src/brief.ts", "skills/agent-orchestration/references/review.md"],
    runSelector: (mode) => (mode === "all" ? full31 : subset),
  });
  assert.equal(skillsRef.mode, "all");
  assert.equal(skillsRef.reason, "guarded-prefix");
  assert.equal(skillsRef.shards.length, 31);

  const selectorFailed = decideMergeGroupSelection({
    baseSha: VALID_SHA,
    changedPaths: ["engine/src/mcp/ops.ts"],
    runSelector: () => undefined,
  });
  assert.equal(selectorFailed.mode, "all");
  assert.equal(selectorFailed.reason, "selector-failed");
  assert.equal(selectorFailed.count, FALLBACK_SHARD_COUNT);
  assert.equal(selectorFailed.shards.length, FALLBACK_SHARD_COUNT);

  const engineOnly = decideMergeGroupSelection({
    baseSha: VALID_SHA,
    changedPaths: ["engine/src/commands/review/entry-p4c.ts", "changes/foo.md"],
    runSelector: (mode, base) => {
      assert.equal(mode, "base");
      assert.equal(base, VALID_SHA);
      return subset;
    },
  });
  assert.equal(engineOnly.mode, "base");
  assert.equal(engineOnly.reason, "pr-selector");
  assert.deepEqual(engineOnly.shards, ["1/31"]);
});

await test("evaluateReplayRun and summarizeReplay catch PR #1332 skills/references regression under guarded rule", () => {
  assert.equal(normalizeUnitShardName("unit (6/26)"), "6/26");
  assert.equal(normalizeUnitShardName("6/26"), "6/26");

  const fixtures: readonly ReplayRunInput[] = [
    {
      id: 50725969961,
      headSha: HEAD_SHA,
      baseSha: VALID_SHA,
      conclusion: "failure",
      failedShards: ["unit (6/26)"],
      changedPaths: [
        "changes/feat-1329-slice0-items-brief.md",
        "engine/src/brief.ts",
        "skills/agent-orchestration/references/review.md",
      ],
      rawPlan: { count: 26, shards: ["1/26", "2/26", "3/26"] },
      allCount: 26,
    },
    {
      id: 51517894493,
      headSha: HEAD_SHA,
      baseSha: VALID_SHA,
      conclusion: "failure",
      failedShards: ["unit (27/30)"],
      changedPaths: ["engine/src/commands/landing/forge/entry.ts"],
      rawPlan: { count: 30, shards: [] },
      allCount: 30,
    },
    {
      id: 51770000001,
      headSha: HEAD_SHA,
      baseSha: VALID_SHA,
      conclusion: "success",
      failedShards: [],
      changedPaths: ["engine/src/commands/review/entry-p4c.ts", "changes/note.md"],
      rawPlan: { count: 31, shards: ["1/31"] },
      allCount: 31,
    },
    {
      id: 51770000002,
      headSha: HEAD_SHA,
      baseSha: VALID_SHA,
      conclusion: "success",
      failedShards: [],
      changedPaths: ["engine/src/unknown-unmapped.ts"],
      rawPlan: { count: 31, shards: buildAllShards(31) },
      allCount: 31,
    },
  ];

  const [pr1332, flake1789, engineOnly, unmapped] = fixtures.map(evaluateReplayRun);
  assert.ok(pr1332 && flake1789 && engineOnly && unmapped);
  const evals = [pr1332, flake1789, engineOnly, unmapped];
  assert.deepEqual(pr1332.missedRaw, ["6/26"]);
  assert.deepEqual(pr1332.missedGuarded, []);
  assert.equal(pr1332.guardedReason, "guarded-prefix");
  assert.equal(pr1332.guardedSelectedCount, 26);

  assert.deepEqual(flake1789.missedRaw, ["27/30"]);
  assert.deepEqual(flake1789.missedGuarded, ["27/30"]);
  assert.equal(flake1789.guardedSelectedCount, 0);

  assert.equal(engineOnly.guardedSelectedCount, 1);
  assert.equal(unmapped.guardedSelectedCount, 31);

  const summary = summarizeReplay(evals);
  assert.equal(summary.groupsExamined, 4);
  assert.equal(summary.failedGroups, 2);
  assert.equal(summary.totalFailedShards, 2);
  assert.equal(summary.totalShardsBefore, 26 + 30 + 31 + 31);
  assert.equal(summary.totalShardsAfterRaw, 3 + 0 + 1 + 31);
  assert.equal(summary.totalShardsAfterGuarded, 26 + 0 + 1 + 31);
  assert.equal(summary.savedShardsRaw, 118 - 35);
  assert.equal(summary.savedShardsGuarded, 118 - 58);
  assert.equal(summary.zeroShardGroupsGuarded, 1);
  assert.equal(summary.allShardGroupsGuarded, 2);
  assert.deepEqual(summary.missedRaw, [
    { id: 50725969961, shard: "6/26" },
    { id: 51517894493, shard: "27/30" },
  ]);
  assert.deepEqual(summary.missedGuarded, [{ id: 51517894493, shard: "27/30" }]);

  const md = formatReplayMarkdown(summary, evals);
  assert.match(md, /\| Groups examined \| 4 \| 4 \| 4 \|/u);
  assert.match(md, /\| 50725969961 \| 6\/26 \| 3\/26 \| 26\/26 \| guarded-prefix \| - \|/u);
  assert.match(md, /\| 51517894493 \| 27\/30 \| 0\/30 \| 0\/30 \| pr-selector \| 27\/30 \|/u);
});
