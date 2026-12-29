import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

import { analyzeHotspots } from "./hotspots.ts";

const scriptPath = resolve(import.meta.dirname, "hotspots.ts");

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-hotspots-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeRel(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function git(cwd: string, args: string[], timestamp?: number): string {
  const iso = timestamp !== undefined ? `${timestamp} +0000` : "1700000000 +0000";
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_AUTHOR_DATE: iso,
      GIT_COMMITTER_DATE: iso,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initRepo(root: string): void {
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.name", "Test"]);
  git(root, ["config", "user.email", "test@example.com"]);
}

void test("analyzeHotspots uses parent-2 timestamps on deterministic merge commits and counts distinct PRs", () => {
  withTempDir((root) => {
    initRepo(root);
    const fixedCommitterTs = 1700000000;
    const baseTs = 1750000000;
    const oldTs = baseTs - 72 * 3600;
    const inWindow1 = baseTs - 10 * 3600;
    const inWindow2 = baseTs - 4 * 3600;
    const inWindow3 = baseTs - 1 * 3600;

    mkdirSync(join(root, "engine/knip.d"), { recursive: true });
    writeRel(root, "engine/knip.json", "line0\n");
    writeRel(root, "engine/other.ts", "const a = 1;\n");
    git(root, ["add", "."], fixedCommitterTs);
    git(root, ["commit", "-m", "root"], fixedCommitterTs);

    const mergeFeature = (
      branch: string,
      subject: string,
      parent2Ts: number,
      changes: Record<string, string>,
    ) => {
      git(root, ["checkout", "-b", branch, "main"], parent2Ts);
      for (const [rel, content] of Object.entries(changes)) {
        writeRel(root, rel, content);
      }
      git(root, ["add", "."], parent2Ts);
      git(root, ["commit", "-m", subject], parent2Ts);
      git(root, ["checkout", "main"], fixedCommitterTs);
      git(root, ["merge", "--no-ff", branch, "-m", subject], fixedCommitterTs);
    };

    mergeFeature("p-old", "chore: old (#100)", oldTs, {
      "engine/knip.json": "line0\nold\n",
    });
    mergeFeature("p-1", "feat: one (#101)", inWindow1, {
      "engine/knip.json": "line0\nold\na\n",
      "engine/other.ts": "const a = 2;\n",
    });
    mergeFeature("p-2", "feat: one follow-up (#101)", inWindow2, {
      "engine/knip.json": "line0\nold\na\nb\n",
    });
    mergeFeature("p-3", "feat: two (#102)", inWindow3, {
      "engine/knip.json": "line0\nold\na\nb\nc\n",
      "engine/other.ts": "const a = 3;\n",
    });

    const report = analyzeHotspots(root, {
      ref: "main",
      intervalHours: 48,
      minTouches: 2,
      limit: 50,
    });

    assert.equal(report.commitsScanned, 5);
    assert.equal(report.commitsInWindow, 3);
    assert.equal(report.newestTimestamp, inWindow3);
    assert.equal(report.hotspots.length, 2);

    assert.deepEqual(report.hotspots[0], {
      path: "engine/knip.json",
      touches: 3,
      distinctPRs: 2,
      addedLines: 3,
      deletedLines: 0,
      addRatio: 1,
      appendHeavy: true,
      fragmentDir: "engine/knip.d",
    });

    assert.deepEqual(report.hotspots[1], {
      path: "engine/other.ts",
      touches: 2,
      distinctPRs: 2,
      addedLines: 2,
      deletedLines: 2,
      addRatio: 0.5,
      appendHeavy: false,
      fragmentDir: null,
    });
  });
});

void test("analyzeHotspots uses the last PR number in revert subjects", () => {
  withTempDir((root) => {
    initRepo(root);
    const ts = 1750000000;
    writeRel(root, "engine/root.txt", "0\n");
    git(root, ["add", "."], ts);
    git(root, ["commit", "-m", "root"], ts);

    writeRel(root, "engine/a.txt", "1\n");
    git(root, ["add", "."], ts + 10);
    git(root, ["commit", "-m", 'Revert "x (#1)" (#11)'], ts + 10);

    writeRel(root, "engine/a.txt", "2\n");
    git(root, ["add", "."], ts + 20);
    git(root, ["commit", "-m", 'Revert "x (#1)" (#12)'], ts + 20);

    const report = analyzeHotspots(root, {
      ref: "main",
      intervalHours: 48,
      minTouches: 2,
      limit: 10,
    });
    assert.equal(report.hotspots.length, 1);
    assert.equal(report.hotspots[0]?.distinctPRs, 2);
  });
});

void test("CLI --json outputs valid JSON and invalid flags or refs exit 2 cleanly", () => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const jsonRun = spawnSync(
    process.execPath,
    [
      scriptPath,
      "--ref",
      "HEAD",
      "--limit",
      "5",
      "--interval-hours",
      "48",
      "--min-touches",
      "1",
      "--json",
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(jsonRun.status, 0);
  const parsed = JSON.parse(jsonRun.stdout) as { ref: string; hotspots: unknown[] };
  assert.equal(parsed.ref, "HEAD");
  assert.equal(Array.isArray(parsed.hotspots), true);

  const badRun = spawnSync(process.execPath, [scriptPath, "--limit", "0"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(badRun.status, 2);

  const unknownRun = spawnSync(process.execPath, [scriptPath, "--bogus"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(unknownRun.status, 2);

  withTempDir((tmp) => {
    const outFile = join(tmp, "should-not-exist");
    const injectRun = spawnSync(process.execPath, [scriptPath, "--ref", `--output=${outFile}`], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    assert.equal(injectRun.status, 2);
    assert.equal(existsSync(outFile), false);
    assert.doesNotMatch(injectRun.stderr, /\n\s+at /u);

    const missingRun = spawnSync(process.execPath, [scriptPath, "--ref", "nonexistent-ref"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    assert.equal(missingRun.status, 2);
    assert.doesNotMatch(missingRun.stderr, /\n\s+at /u);
  });
});
