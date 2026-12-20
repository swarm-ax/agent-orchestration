import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

void test("commands compare live Python and detect altered output", () => {
  const dir = mkdtempSync(join(tmpdir(), "replay-commands-"));
  const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
    .pathname;
  const alter = join(dir, "alter.py");
  const slow = join(dir, "slow.py");
  writeFileSync(slow, "import time\ntime.sleep(10)\n");
  writeFileSync(alter, "print('altered candidate')\n");
  writeFileSync(join(dir, "assets.yaml"), "");
  writeFileSync(join(dir, "ledger.jsonl"), "");
  writeFileSync(join(dir, "snapshot.json"), '{"threads":[]}');
  mkdirSync(join(dir, "plans"));
  writeFileSync(
    join(dir, "plans", "sample.md"),
    "# Roadmap\n\n## Current state\nRepo: demo/fixture\n\n| ID | Item | State | PR / issue | Needs owner | After | Note | Threads |\n|---|---|---|---|---|---|---|---|\n| a | One | pending | #7 | no | | | |\n",
  );
  try {
    const args = ["commands", "--fixture-dir", dir, "--orch-path", orch];
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      AGENT_ORCHESTRATION_ASSETS: join(dir, "assets.yaml"),
      AGENT_ORCHESTRATION_LEDGER: join(dir, "ledger.jsonl"),
    };
    for (const [argv, expected] of [
      [
        ["backlog", "--repo", "fixture", "--repo-dir", ".", "--plans-dir", "plans"],
        "action: dispatch #7 next",
      ],
      [
        ["tick", "--plans-dir", "plans", "--snapshot", "snapshot.json", "--repo", "."],
        "action: none",
      ],
      [
        ["land-check", "--plan", "--ref", "fixture", "--risk", "low", "--repo", "."],
        "hold landing",
      ],
    ] as const) {
      const actual = spawnSync("python3", [orch, ...argv], {
        cwd: dir,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      assert.ok(actual.stdout.includes(expected), actual.stdout + actual.stderr);
    }
    const same = run(...args);
    assert.equal(same.status, 0, same.stderr);
    assert.equal((JSON.parse(same.stdout) as { total_rows: number }).total_rows, 3);
    assert.equal(run(...args, "--candidate-cmd", JSON.stringify(["python3", alter])).status, 1);
    assert.equal(run("commands", "--fixture-dir", "--orch-path", orch).status, 2);
    assert.equal(run(...args, "--timeout-ms", "0").status, 2);
    assert.equal(
      run(...args, "--candidate-cmd", JSON.stringify(["python3", slow]), "--timeout-ms", "300")
        .status,
      2,
    );
    assert.ok(run(...args, "--format", "markdown").stdout.includes("Status | Differences"));
    assert.equal(run(...args, "--command", "unknown").status, 2);
    symlinkSync(join(dir, "assets.yaml"), join(dir, "link"));
    assert.equal(run(...args).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
