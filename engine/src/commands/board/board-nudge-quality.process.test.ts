import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runBoardCommand } from "./board.ts";
import { plan, row } from "./host-harness.process.test.ts";

function makeFixture(opts: { assets?: string; policy?: string; stalePlan?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "board-nudge-quality-"));
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const plans = join(home, "plans");
  mkdirSync(plans, { recursive: true });
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(
    join(home, "assets.yaml"),
    opts.assets ?? "preferences: {ledger: {usage_enabled: true}}\n",
  );
  if (opts.policy !== undefined) {
    writeFileSync(join(repo, ".agents", "orchestration.md"), opts.policy);
  }
  if (opts.stalePlan !== false) {
    const planPath = join(plans, "n.md");
    writeFileSync(planPath, plan([row("n1", "running")], "Owner thread: owner-1"));
    const old = new Date("2026-03-01T00:00:00Z");
    utimesSync(planPath, old, old);
  }
  const env = {
    cwd: repo,
    home,
    assetsPath: join(home, "assets.yaml"),
    env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", TZ: "UTC" },
  };
  return {
    dir,
    home,
    repo,
    plans,
    ledgerPath: join(home, "ledger.jsonl"),
    nudgePath: join(plans, ".board-nudges.json"),
    env,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function readJsonLines(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

void test("board --nudge with usage_enabled writes quality claim row once per day", () => {
  const fx = makeFixture({});
  try {
    const argv = ["--nudge", "--now", "2026-04-01T00:00:00+00:00"];
    const first = runBoardCommand(argv, fx.env);
    assert.equal(first.kind, "handled");
    assert.equal(first.exitCode, 0);
    assert.ok(first.stdout.includes("action: nudge owner-1 for n (stale plan)"));
    assert.ok(first.stdout.includes("send the listed daily nudges"));

    const saved = JSON.parse(readFileSync(fx.nudgePath, "utf8")) as {
      days: Record<string, string>;
    };
    assert.deepEqual(saved.days, { n: "2026-04-01" });

    const [firstRow, ...rest] = readJsonLines(fx.ledgerPath);
    assert.equal(rest.length, 0);
    assert.ok(firstRow !== undefined);
    assert.equal(firstRow.event, "board-nudge");
    assert.equal(firstRow.ts, "2026-04-01T00:00:00+00:00");
    assert.equal(firstRow.reason, "stale");
    assert.equal(typeof firstRow.thread_key, "string");
    assert.equal(typeof firstRow.claim, "string");

    // Re-running on the same day emits no nudge and appends no duplicate quality row.
    const second = runBoardCommand(argv, fx.env);
    assert.equal(second.kind, "handled");
    assert.equal(second.exitCode, 0);
    assert.ok(!second.stdout.includes("action: nudge owner-1"));
    assert.equal(readJsonLines(fx.ledgerPath).length, 1);
  } finally {
    fx.cleanup();
  }
});

void test("board --nudge skips quality ledger when repo policy disables Ledger.usage_enabled", () => {
  const fx = makeFixture({
    policy: '- Ledger: {"usage_enabled": false}\n',
  });
  try {
    const res = runBoardCommand(["--nudge", "--now", "2026-04-01T00:00:00+00:00"], fx.env);
    assert.equal(res.kind, "handled");
    assert.equal(res.exitCode, 0);
    assert.ok(res.stdout.includes("action: nudge owner-1 for n (stale plan)"));

    const saved = JSON.parse(readFileSync(fx.nudgePath, "utf8")) as {
      days: Record<string, string>;
    };
    assert.deepEqual(saved.days, { n: "2026-04-01" });
    assert.throws(() => readFileSync(fx.ledgerPath, "utf8"), { code: "ENOENT" });
  } finally {
    fx.cleanup();
  }
});
