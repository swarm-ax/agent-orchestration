import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
const entry = new URL("./entry.ts", import.meta.url).pathname;
function run(...args: string[]) {
  return spawnSync(process.execPath, [entry, ...args], { encoding: "utf8" });
}
void test("CLI rejects missing option values", () => {
  assert.equal(run("sanitize", "--in", "--out", "x").status, 2);
});
void test("CLI detects fixture divergence", () => {
  const fixtures = new URL("../../../tests/fixtures/replay/", import.meta.url).pathname;
  assert.equal(
    run(
      "compare",
      "--baseline",
      `${fixtures}baseline-replay.jsonl`,
      "--candidate",
      `${fixtures}candidate-match.jsonl`,
    ).status,
    0,
  );
  assert.equal(
    run(
      "compare",
      "--baseline",
      `${fixtures}baseline-replay.jsonl`,
      "--candidate",
      `${fixtures}candidate-diverged.jsonl`,
    ).status,
    1,
  );
});

void test("CLI fails closed on private terms and enforces limits", () => {
  const input = '{"event":"complete","repo":"sensitive"}\n';
  const dir = mkdtempSync(join(tmpdir(), "replay-test-"));
  const termFile = join(dir, "terms");
  writeFileSync(termFile, "repo-1\n");
  try {
    const leak = spawnSync(process.execPath, [entry, "sanitize", "--private-terms", termFile], {
      encoding: "utf8",
      input,
    });
    assert.equal(leak.status, 1);
    assert.equal(leak.stdout, "");
    assert.equal(leak.stderr.includes("repo-1"), false);
    assert.equal(leak.stderr, "Private terms matched: 1\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const limited = spawnSync(process.execPath, [entry, "sanitize", "--max-bytes", "1"], {
    encoding: "utf8",
    input,
  });
  assert.equal(limited.status, 2);
  assert.equal(limited.stdout, "");
});
