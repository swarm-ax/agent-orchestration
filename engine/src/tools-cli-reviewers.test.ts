import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, symlinkSync, truncateSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

void test("reviewers CLI dispatch and input handling", () => {
  const dir = mkdtempSync(join(tmpdir(), "reviewers-"));
  const file = join(dir, "input.json");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["src/cli.ts", "reviewers", ...args], { encoding: "utf8" });
  try {
    const help = run("--help");
    assert.equal(help.status, 0);
    assert.ok(help.stdout.trim().split("\n").length <= 5);
    writeFileSync(file, "[]");
    assert.equal(run("table", "--input", file).status, 0);
    assert.equal(run("table", "--input", file, "--json").stdout.trim(), "[]");
    assert.equal(run("rank", "--input", file, "--stratum", "std:full").status, 0);
    assert.equal(run("rank", "--input", file, "--stratum", "bad").status, 2);
    assert.equal(run("rotation", "--input", file).status, 2);
    writeFileSync(file, '{"eProcessAbuse":12}');
    assert.equal(
      (JSON.parse(run("abuse", "--input", file).stdout) as { flagged: boolean }).flagged,
      true,
    );
    assert.equal(run("rotation", "--input", file).status, 0);
    writeFileSync(file, '{"eProcessAbuse":"bad"}');
    assert.equal(run("abuse", "--input", file).status, 2);
    writeFileSync(file, "{");
    assert.equal(run("abuse", "--input", file).status, 2);
    assert.equal(run("table").status, 2);
    assert.equal(run("unknown").status, 2);
    const link = join(dir, "link");
    symlinkSync(file, link);
    assert.equal(run("table", "--input", link).status, 2);
    truncateSync(file, 32 * 1024 * 1024 + 1);
    assert.equal(run("table", "--input", file).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
