import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

void test("shadow requires a ledger and detects candidate divergence", () => {
  const fixtures = new URL("../../../tests/fixtures/replay/", import.meta.url).pathname;
  const ledger = `${fixtures}shadow-slice.jsonl`;
  assert.equal(run("shadow").status, 2);
  const same = run("shadow", "--ledger", ledger);
  assert.equal(same.status, 0);
  assert.equal((JSON.parse(same.stdout) as { status: string }).status, "ok");
  const different = run(
    "shadow",
    "--ledger",
    ledger,
    "--candidate",
    `${fixtures}shadow-candidate-diverged.jsonl`,
  );
  assert.equal(different.status, 1);
  assert.equal((JSON.parse(different.stdout) as { status: string }).status, "diverged");
  const subset = run("shadow", "--ledger", ledger, "--slice-start", "1", "--slice-limit", "2");
  assert.equal((JSON.parse(subset.stdout) as { total_rows: number }).total_rows, 2);
});

void test("shadow writes trace only after privacy check", () => {
  const fixtures = new URL("../../../tests/fixtures/replay/", import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), "shadow-test-"));
  const terms = join(dir, "terms");
  const trace = join(dir, "trace");
  try {
    writeFileSync(terms, "repo-1\n");
    const blocked = run(
      "shadow",
      "--ledger",
      `${fixtures}shadow-slice.jsonl`,
      "--private-terms",
      terms,
      "--out-trace",
      trace,
    );
    assert.equal(blocked.status, 1);
    assert.equal(blocked.stderr.includes("repo-1"), false);
    assert.throws(() => readFileSync(trace));
    assert.equal(
      run("shadow", "--ledger", `${fixtures}shadow-slice.jsonl`, "--out-trace", trace).status,
      0,
    );
    assert.equal(readFileSync(trace, "utf8").includes("synthetic secret"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
