import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

import { checkHotspotAdvisories, findSiblingFragmentDir } from "./hotspot-advisory.ts";

const scriptPath = resolve(import.meta.dirname, "hotspot-advisory.ts");

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-hotspot-adv-"));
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initRepo(root: string): void {
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
}

void test("findSiblingFragmentDir matches exact and suffix *.d directories for data/config files", () => {
  withTempDir((root) => {
    mkdirSync(join(root, "engine/knip.d"), { recursive: true });
    writeRel(root, "engine/knip.json", "{}\n");
    mkdirSync(join(root, "engine/tooling/test-timing/weights.d"), { recursive: true });
    writeRel(root, "engine/tooling/test-timing/process-weights.json", "{}\n");
    mkdirSync(join(root, "items.d"), { recursive: true });
    writeRel(root, "foo_items.yaml", "a: 1\n");
    mkdirSync(join(root, "alpha.d"), { recursive: true });
    mkdirSync(join(root, "beta-alpha.d"), { recursive: true });
    writeRel(root, "beta-alpha.toml", "k = 1\n");

    assert.deepEqual(findSiblingFragmentDir(root, "engine/knip.json"), {
      fragmentDir: "engine/knip.d",
      suggestedPath: "engine/knip.d/<slug>.json",
    });
    assert.deepEqual(
      findSiblingFragmentDir(root, "engine/tooling/test-timing/process-weights.json"),
      {
        fragmentDir: "engine/tooling/test-timing/weights.d",
        suggestedPath: "engine/tooling/test-timing/weights.d/<slug>.json",
      },
    );
    assert.deepEqual(findSiblingFragmentDir(root, "foo_items.yaml"), {
      fragmentDir: "items.d",
      suggestedPath: "items.d/<slug>.yaml",
    });
    assert.deepEqual(findSiblingFragmentDir(root, "beta-alpha.toml"), {
      fragmentDir: "beta-alpha.d",
      suggestedPath: "beta-alpha.d/<slug>.toml",
    });
  });
});

void test("findSiblingFragmentDir rejects code/doc files, symlinks, unrelated dirs, and invalid paths", () => {
  withTempDir((root) => {
    mkdirSync(join(root, "engine/knip.d"), { recursive: true });
    mkdirSync(join(root, "engine/tooling/test-timing/weights.d"), { recursive: true });
    mkdirSync(join(root, "real-dir"), { recursive: true });
    symlinkSync(join(root, "real-dir"), join(root, "link.d"));
    writeRel(root, "link.json", "{}\n");
    mkdirSync(join(root, "engine/src/slice-router/host-shape/other.d"), { recursive: true });
    writeRel(root, "engine/src/slice-router/host-shape/must-answer.json", "{}\n");
    mkdirSync(join(root, ".d"), { recursive: true });

    assert.equal(findSiblingFragmentDir(root, "engine/knip.config.ts"), null);
    assert.equal(
      findSiblingFragmentDir(root, "engine/tooling/test-timing/process-weights.ts"),
      null,
    );
    assert.equal(findSiblingFragmentDir(root, "engine/knip.md"), null);
    assert.equal(findSiblingFragmentDir(root, "link.json"), null);
    assert.equal(
      findSiblingFragmentDir(root, "engine/src/slice-router/host-shape/must-answer.json"),
      null,
    );
    assert.equal(findSiblingFragmentDir(root, ""), null);
    assert.equal(findSiblingFragmentDir(root, "/etc/hosts.json"), null);
    assert.equal(findSiblingFragmentDir(root, "../escape.json"), null);
    assert.equal(findSiblingFragmentDir(root, "engine/../knip.json"), null);
    assert.equal(findSiblingFragmentDir(root, "engine/knip.d/"), null);
    assert.equal(findSiblingFragmentDir(root, "foo.json"), null);
  });
});

void test("checkHotspotAdvisories flags additions only and ignores deletions and files without *.d", () => {
  withTempDir((root) => {
    initRepo(root);
    mkdirSync(join(root, "engine/knip.d"), { recursive: true });
    writeRel(root, "engine/knip.json", '{\n  "a": 1,\n  "b": 2\n}\n');
    writeRel(root, "engine/plain.json", '{"x": 1}\n');
    writeRel(root, "engine/knip.d/base.json", '{"entry": []}\n');
    git(root, "add", ".");
    git(root, "commit", "-m", "initial");

    git(root, "checkout", "-b", "feature/add");
    writeRel(root, "engine/knip.json", '{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}\n');
    writeRel(root, "engine/plain.json", '{"x": 1, "y": 2}\n');
    git(root, "add", ".");
    git(root, "commit", "-m", "add line");

    assert.deepEqual(checkHotspotAdvisories(root, { includeWorkingTree: false }), [
      {
        file: "engine/knip.json",
        addedLines: 2,
        fragmentDir: "engine/knip.d",
        suggestedPath: "engine/knip.d/<slug>.json",
      },
    ]);

    writeRel(root, "engine/knip.json", '{\n  "a": 1,\n  "b": 2,\n  "c": 3,\n  "d": 4\n}\n');
    assert.deepEqual(checkHotspotAdvisories(root), [
      {
        file: "engine/knip.json",
        addedLines: 3,
        fragmentDir: "engine/knip.d",
        suggestedPath: "engine/knip.d/<slug>.json",
      },
    ]);

    git(root, "checkout", "--", "engine/knip.json");
    git(root, "checkout", "main");
    git(root, "checkout", "-b", "feature/delete-only");
    writeRel(root, "engine/knip.json", '{\n  "a": 1\n}\n');
    git(root, "add", ".");
    git(root, "commit", "-m", "prune line");

    assert.deepEqual(checkHotspotAdvisories(root, { includeWorkingTree: false }), []);
  });
});

void test("checkHotspotAdvisories uses merge-base on diverged branch and fails open on shallow clone", () => {
  withTempDir((base) => {
    const origin = join(base, "origin");
    const shallow = join(base, "shallow");
    mkdirSync(origin, { recursive: true });
    initRepo(origin);
    mkdirSync(join(origin, "engine/knip.d"), { recursive: true });
    writeRel(origin, "engine/knip.d/base.json", '{"entry": []}\n');
    writeRel(origin, "engine/knip.json", '{\n  "a": 1\n}\n');
    writeRel(origin, "engine/other.txt", "v1\n");
    git(origin, "add", ".");
    git(origin, "commit", "-m", "c1");

    git(origin, "checkout", "-b", "feature/unrelated");
    writeRel(origin, "engine/other.txt", "v2\n");
    git(origin, "add", ".");
    git(origin, "commit", "-m", "unrelated change");

    git(origin, "checkout", "main");
    writeRel(origin, "engine/knip.json", "{}\n");
    git(origin, "add", ".");
    git(origin, "commit", "-m", "upstream knip shrink");

    git(origin, "checkout", "feature/unrelated");
    const rawVsBase = git(origin, "diff", "--numstat", "main", "HEAD", "--", "engine/knip.json")
      .trim()
      .split("\t");
    assert.ok(Number(rawVsBase[0]) > Number(rawVsBase[1]));
    assert.deepEqual(checkHotspotAdvisories(origin, { includeWorkingTree: false }), []);

    git(origin, "checkout", "main");
    git(base, "clone", "--depth", "1", `file://${origin}`, shallow);
    git(shallow, "checkout", "-b", "feature/shallow");
    writeRel(shallow, "engine/knip.json", '{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}\n');
    git(shallow, "add", ".");
    git(shallow, "commit", "-m", "shallow add");
    writeRel(origin, "engine/other.txt", "v3\n");
    git(origin, "add", ".");
    git(origin, "commit", "-m", "advance origin");
    git(shallow, "fetch", "--depth", "1", "origin", "main");
    assert.deepEqual(checkHotspotAdvisories(shallow, { includeWorkingTree: false }), []);

    const cliShallow = spawnSync(process.execPath, [scriptPath, "--repo-root", shallow], {
      encoding: "utf8",
    });
    assert.equal(cliShallow.status, 0);
    assert.equal(cliShallow.stdout, "");
  });
});

void test("checkHotspotAdvisories fails open on missing base ref and non-git dir", () => {
  withTempDir((root) => {
    initRepo(root);
    mkdirSync(join(root, "engine/knip.d"), { recursive: true });
    writeRel(root, "engine/knip.json", '{"a": 1}\n');
    git(root, "add", ".");
    git(root, "commit", "-m", "initial");

    assert.deepEqual(checkHotspotAdvisories(root, { baseRef: "refs/heads/does-not-exist" }), []);
  });

  withTempDir((root) => {
    assert.deepEqual(checkHotspotAdvisories(root), []);
  });
});

void test("CLI always exits 0 and prints exact advisory line or empty stdout", () => {
  withTempDir((root) => {
    initRepo(root);
    mkdirSync(join(root, "engine/knip.d"), { recursive: true });
    writeRel(root, "engine/knip.json", '{\n  "a": 1\n}\n');
    git(root, "add", ".");
    git(root, "commit", "-m", "initial");

    const cleanRun = spawnSync(process.execPath, [scriptPath, "--repo-root", root], {
      encoding: "utf8",
    });
    assert.equal(cleanRun.status, 0);
    assert.equal(cleanRun.stdout, "");

    git(root, "checkout", "-b", "feature/cli-add");
    writeRel(root, "engine/knip.json", '{\n  "a": 1,\n  "b": 2\n}\n');
    git(root, "add", ".");
    git(root, "commit", "-m", "add b");

    const dirtyRun = spawnSync(process.execPath, [scriptPath, "--repo-root", root], {
      encoding: "utf8",
    });
    assert.equal(dirtyRun.status, 0);
    assert.equal(
      dirtyRun.stdout,
      "advisory: engine/knip.json adds 2 line(s); prefer a per-PR fragment at engine/knip.d/<slug>.json instead of editing the shared file\n",
    );
  });
});
