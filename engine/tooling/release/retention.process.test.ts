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
