import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { runBoardCommand } from "./board.ts";
import { plan, row } from "./host-harness.process.test.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const SCRIPTS = join(REPO_ROOT, "skills/agent-orchestration/scripts");

function makeFixture(opts: { assets?: string; policy?: string; stalePlan?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "board-nudge-quality-"));
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const configDir = join(home, ".config", "agent-orchestration");
  const plans = join(configDir, "plans");
  const assetsPath = join(configDir, "assets.yaml");
  mkdirSync(plans, { recursive: true });
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(assetsPath, opts.assets ?? "preferences: {ledger: {usage_enabled: true}}\n");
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
    assetsPath,
    env: {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      TZ: "UTC",
    },
  };
  return {
    dir,
    home,
    repo,
    plans,
    ledgerPath: join(configDir, "ledger.jsonl"),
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

function runPyBoard(fx: ReturnType<typeof makeFixture>, argv: string[]) {
  const proc = spawnSync(
    "python3",
    [join(SCRIPTS, "orch.py"), "board", "--plans-dir", fx.plans, ...argv],
    {
      cwd: fx.repo,
      env: { ...fx.env.env, AO_NO_ENGINE: "1", LANG: "C.UTF-8" },
      encoding: "utf8",
    },
  );
  assert.equal(proc.error, undefined);
  return { exitCode: proc.status ?? 1, stdout: proc.stdout, stderr: proc.stderr };
}

void test("F2: invalid Ledger policies skip quality ledger matching real orch.py", () => {
  const invalidPolicies = [
    '- Ledger: {"usage_enabled": "no"}\n',
    "- Ledger: null\n",
    "- Ledger: 0\n",
    "- Ledger: []\n",
    '- Ledger: {"daily_min_ratio": 9}\n',
    '- Ledger: {"daily_min_ratio": 9, "usage_enabled": true}\n',
  ];
  const argv = ["--nudge", "--now", "2026-04-01T00:00:00+00:00"];
  for (const policy of invalidPolicies) {
    const tsFx = makeFixture({ policy });
    const pyFx = makeFixture({ policy });
    try {
      const tsRes = runBoardCommand(["--plans-dir", tsFx.plans, ...argv], tsFx.env);
      const pyRes = runPyBoard(pyFx, argv);
      assert.equal(tsRes.kind, "handled", policy);
      assert.equal(tsRes.exitCode, pyRes.exitCode, policy);
      assert.equal(tsRes.stderr, pyRes.stderr, policy);
      assert.equal(
        tsRes.stdout.replaceAll(tsFx.plans, "<PDIR>").replaceAll(tsFx.env.assetsPath, "<ASSETS>"),
        pyRes.stdout.replaceAll(pyFx.plans, "<PDIR>").replaceAll(pyFx.env.assetsPath, "<ASSETS>"),
        policy,
      );
      assert.equal(existsSync(tsFx.ledgerPath), false, `TS wrote ledger for ${policy}`);
      assert.equal(existsSync(pyFx.ledgerPath), false, `PY wrote ledger for ${policy}`);
      assert.equal(
        readFileSync(tsFx.nudgePath, "utf8"),
        readFileSync(pyFx.nudgePath, "utf8"),
        policy,
      );
    } finally {
      tsFx.cleanup();
      pyFx.cleanup();
    }
  }
});

void test("R2-1: valid float daily_min_ratio policies write 1 quality ledger row matching real orch.py", () => {
  const validPolicies = [
    '- Ledger: {"daily_min_ratio": 0.5}\n',
    '- Ledger: {"daily_min_ratio": 1.0}\n',
    '- Ledger: {"daily_min_ratio": 0.0}\n',
    '- Ledger: {"daily_min_ratio": 5e-1}\n',
  ];
  const argv = ["--nudge", "--now", "2026-04-01T00:00:00+00:00"];
  for (const policy of validPolicies) {
    const tsFx = makeFixture({ policy });
    const pyFx = makeFixture({ policy });
    try {
      const tsRes = runBoardCommand(["--plans-dir", tsFx.plans, ...argv], tsFx.env);
      const pyRes = runPyBoard(pyFx, argv);
      assert.equal(tsRes.kind, "handled", policy);
      assert.equal(tsRes.exitCode, pyRes.exitCode, policy);
      assert.equal(tsRes.stderr, pyRes.stderr, policy);
      assert.equal(
        tsRes.stdout.replaceAll(tsFx.plans, "<PDIR>").replaceAll(tsFx.env.assetsPath, "<ASSETS>"),
        pyRes.stdout.replaceAll(pyFx.plans, "<PDIR>").replaceAll(pyFx.env.assetsPath, "<ASSETS>"),
        policy,
      );
      assert.equal(existsSync(tsFx.ledgerPath), true, `TS missed ledger for ${policy}`);
      assert.equal(existsSync(pyFx.ledgerPath), true, `PY missed ledger for ${policy}`);
      assert.equal(readJsonLines(tsFx.ledgerPath).length, 1, `TS row count for ${policy}`);
      assert.equal(readJsonLines(pyFx.ledgerPath).length, 1, `PY row count for ${policy}`);
      assert.equal(
        readFileSync(tsFx.nudgePath, "utf8"),
        readFileSync(pyFx.nudgePath, "utf8"),
        policy,
      );
    } finally {
      tsFx.cleanup();
      pyFx.cleanup();
    }
  }
});

void test("F1: --mine --nudge rejects bad .skill-versions.json and wrong --ack-version before claiming", () => {
  const cases: { name: string; argv: string[]; versions?: string; expectDefer?: boolean }[] = [
    {
      name: "invalid version string in .skill-versions.json",
      argv: ["--mine", "owner-1", "--nudge", "--now", "2026-04-01T00:00:00+00:00"],
      versions: '{"owner-1": "bad"}\n',
    },
    {
      name: "corrupt JSON in .skill-versions.json defers cleanly",
      argv: ["--mine", "owner-1", "--nudge", "--now", "2026-04-01T00:00:00+00:00"],
      versions: "{bad",
      expectDefer: true,
    },
    {
      name: "wrong --ack-version 0.0.1",
      argv: [
        "--mine",
        "owner-1",
        "--nudge",
        "--ack-version",
        "0.0.1",
        "--now",
        "2026-04-01T00:00:00+00:00",
      ],
    },
  ];
  for (const tc of cases) {
    const tsFx = makeFixture({});
    const pyFx = makeFixture({});
    try {
      if (tc.versions !== undefined) {
        writeFileSync(join(tsFx.plans, ".skill-versions.json"), tc.versions);
        writeFileSync(join(pyFx.plans, ".skill-versions.json"), tc.versions);
      }
      if (tc.expectDefer === true) {
        assert.throws(
          () => runBoardCommand(["--plans-dir", tsFx.plans, ...tc.argv], tsFx.env),
          tc.name,
        );
      } else {
        const tsRes = runBoardCommand(["--plans-dir", tsFx.plans, ...tc.argv], tsFx.env);
        const pyRes = runPyBoard(pyFx, tc.argv);
        assert.equal(tsRes.kind, "handled", tc.name);
        assert.equal(tsRes.exitCode, 1, tc.name);
        assert.equal(tsRes.exitCode, pyRes.exitCode, tc.name);
        assert.equal(tsRes.stderr, pyRes.stderr, tc.name);
        assert.equal(
          tsRes.stdout.replaceAll(tsFx.plans, "<PDIR>").replaceAll(tsFx.env.assetsPath, "<ASSETS>"),
          pyRes.stdout.replaceAll(pyFx.plans, "<PDIR>").replaceAll(pyFx.env.assetsPath, "<ASSETS>"),
          tc.name,
        );
        assert.equal(existsSync(pyFx.nudgePath), false, `PY wrote nudge for ${tc.name}`);
        assert.equal(existsSync(pyFx.ledgerPath), false, `PY wrote ledger for ${tc.name}`);
      }
      assert.equal(existsSync(tsFx.nudgePath), false, `TS wrote nudge for ${tc.name}`);
      assert.equal(existsSync(tsFx.ledgerPath), false, `TS wrote ledger for ${tc.name}`);
    } finally {
      tsFx.cleanup();
      pyFx.cleanup();
    }
  }
});
