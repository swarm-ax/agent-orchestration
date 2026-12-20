import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));

function run(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
}

void test("the CLI routes new command help to TypeScript and plan close help to Python", () => {
  for (const command of ["rule", "review-pack", "pipe"]) {
    const help = run(process.cwd(), command, "--help");
    assert.equal(help.status, 0, help.stderr);
    assert.equal(help.stderr, "");
    assert.ok(help.stdout.startsWith(`Usage: ${command} `));
    assert.ok(help.stdout.trimEnd().split("\n").length <= 25);
  }
  const help = run(process.cwd(), "plan", "close", "--help");
  assert.equal(help.status, 0, help.stderr);
  assert.ok(help.stdout.includes("usage: orch.py plan"));
  assert.ok(help.stdout.includes("--note NOTE"));
});

void test("the CLI resolves default references from another working directory", () => {
  const result = run(tmpdir(), "rule", "diff-version", "0.123.0..0.123.1", "--json");
  assert.equal(result.status, 0, result.stderr);
  const diff = JSON.parse(result.stdout) as { versions: { version: string }[] };
  assert.equal(diff.versions[0]?.version, "0.123.1");
});

void test("review-pack reads a Git range and propagates a blocker exit status", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "orch-review-pack-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function git(...args: string[]): string {
    const result = spawnSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  git("init");
  git("commit", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "example.ts"), "debugger;\n");
  git("add", "example.ts");
  git("commit", "-m", "head");
  const head = git("rev-parse", "HEAD");
  const result = run(cwd, "review-pack", "--base", base, "--head", head, "--sieve-only", "--json");
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stdout.includes("example.ts"));
});
