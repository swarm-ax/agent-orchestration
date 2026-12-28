import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { planRetention } from "./retention.ts";

const now = new Date("2026-12-27T04:17:00Z");
const old = "2026-11-01T04:17:00Z";
const threshold = "2026-12-13T04:17:00Z";
const young = "2026-12-13T04:17:00.001Z";
const tag = (suffix: number) => `engine-src-${suffix.toString(16).padStart(64, "0")}`;

function release(suffix: number, publishedAt = old) {
  return {
    tag: tag(suffix),
    publishedAt,
    draft: false,
    prerelease: false,
    isLatest: false,
    targetCommitish: "a".repeat(40),
  };
}

void test("hard protections never consume the recent release allowance", () => {
  const releases = [
    { ...release(1), tag: "v0.147.2" },
    { ...release(2), tag: "engine-v0.147.2" },
    { ...release(3, young), draft: true },
    { ...release(4, young), isLatest: true },
    release(5, young),
    { ...release(6, young), targetCommitish: ` ${"B".repeat(40)} ` },
    { ...release(7, young), targetCommitish: " Engine-v0.147.2 " },
    release(8, "invalid"),
    release(9, threshold),
    release(10),
  ];
  const result = planRetention(releases, {
    now,
    keepRecent: 1,
    protectedTags: new Set([tag(5)]),
    protectedCommits: new Set(["b".repeat(40), "engine-v0.147.2"]),
  });
  assert.deepEqual(
    result.keep.map(({ tag: keptTag, reason }) => [keptTag, reason]),
    [
      ["v0.147.2", "non-content-tag"],
      ["engine-v0.147.2", "non-content-tag"],
      [tag(3), "draft"],
      [tag(4), "latest"],
      [tag(5), "protected-tag"],
      [tag(6), "protected-commit"],
      [tag(7), "protected-commit"],
      [tag(8), "invalid-date"],
      [tag(9), "recent-count"],
    ],
  );
  assert.deepEqual(result.delete, [{ tag: tag(10), reason: "expired", publishedAt: old }]);
  assert.deepEqual(result.summary, { total: 10, kept: 9, deleted: 1, protected: 8 });
});

void test("sorts eligible releases by descending date and tag, then applies the age cutoff", () => {
  const releases = [release(9), release(1, young), release(3, threshold), release(2, young)];
  const result = planRetention(releases, { now, keepRecent: 1 });
  assert.deepEqual(result.keep, [
    { tag: tag(2), reason: "recent-count", publishedAt: young },
    { tag: tag(1), reason: "min-age", publishedAt: young },
  ]);
  assert.deepEqual(
    result.delete.map(({ tag: expired }) => expired),
    [tag(3), tag(9)],
  );
  assert.deepEqual(planRetention([...releases].reverse(), { now, keepRecent: 1 }), result);
});

void test("default policy keeps 30 recent releases and protects young releases outside that set", () => {
  const releases = [
    ...Array.from({ length: 31 }, (_, index) => release(index, young)),
    { ...release(31, threshold), prerelease: true },
  ];
  const result = planRetention(releases, { now });
  assert.equal(result.keep.filter(({ reason }) => reason === "recent-count").length, 30);
  assert.deepEqual(result.keep.at(-1), { tag: tag(0), reason: "min-age", publishedAt: young });
  assert.deepEqual(result.delete, [{ tag: tag(31), reason: "expired", publishedAt: threshold }]);
});

void test("CLI prints a plan and rejects malformed input without emitting a partial plan", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "engine-retention-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const releases = join(dir, "releases.json");
  const tags = join(dir, "tags.json");
  const commits = join(dir, "commits.json");
  const cli = fileURLToPath(new URL("./retention.ts", import.meta.url));
  const run = (...flags: string[]) =>
    spawnSync(process.execPath, [cli, "--releases", releases, ...flags], { encoding: "utf8" });

  writeFileSync(releases, JSON.stringify([release(1), release(2), release(3)]));
  writeFileSync(tags, JSON.stringify([tag(2)]));
  writeFileSync(commits, JSON.stringify([` ${"A".repeat(40)}`]));
  const result = run(
    "--now",
    now.toISOString(),
    "--keep-recent",
    "0",
    "--min-age-days",
    "0",
    "--protected-tags",
    tags,
    "--protected-commits",
    commits,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout),
    planRetention([release(1), release(2), release(3)], {
      now,
      keepRecent: 0,
      minAgeDays: 0,
      protectedTags: new Set([tag(2)]),
      protectedCommits: new Set(["a".repeat(40)]),
    }),
  );

  const invalid = (flags: string[], message: RegExp) => {
    const failure = run(...flags);
    assert.equal(failure.status, 1, failure.stderr);
    assert.equal(failure.stdout, "");
    assert.match(failure.stderr, message);
  };
  invalid(["--keep-recent=-1"], /keep-recent/u);
  invalid(["--min-age-days", "1.5"], /min-age-days/u);
  invalid(["--now", "invalid"], /now/u);
  invalid(["--now", "2026-02-30T12:30:00Z"], /now/u);
  invalid(["--unknown", "0"], /unknown/iu);
  invalid(["--min-age-days"], /min-age-days/u);
  writeFileSync(tags, "[false]");
  invalid(["--protected-tags", tags], /protected-tags/u);
  writeFileSync(releases, "[");
  invalid([], /releases/u);
  writeFileSync(releases, JSON.stringify([release(1), { ...release(2), isLatest: "false" }]));
  invalid([], /releases/u);
  writeFileSync(releases, JSON.stringify([release(1), release(1)]));
  invalid([], /duplicate/iu);
});
