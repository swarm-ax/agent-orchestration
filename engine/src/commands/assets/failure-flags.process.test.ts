// Differential parity for `failure` repeated-flag (lastWins) semantics and fail-closed guards.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { runFailureCommand } from "./entry-failure-cmd.ts";
import type { FailureEnv } from "./failure-args.ts";

const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const HOST = "0123456789abcdef0123456789abcdef\n";
const NOW = "2026-06-15T12:00:00Z";
const BASE_ASSETS = "version: 1\nproviders:\n  - id: claude\n    status: ok\n";

type Box = {
  dir: string;
  home: string;
  repo: string;
  other: string;
  assetsPath: string;
  ledger: string;
  env: FailureEnv;
};

function makeBox(t: TestContext): Box {
  const dir = mkdtempSync(join(tmpdir(), "ao-failure-flags-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [home, repo, other] = [join(dir, "home"), join(dir, "repo"), join(dir, "other")];
  const state = join(home, ".local/state/agent-orchestration");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(repo, ".agents"), { recursive: true });
  mkdirSync(join(other, ".agents"), { recursive: true });
  writeFileSync(join(state, "host-id"), HOST, { mode: 0o600 });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, BASE_ASSETS);
  writeFileSync(join(repo, ".agents/orchestration.md"), "# Orchestration\n\n- Repo-name: repo-a\n");
  writeFileSync(
    join(other, ".agents/orchestration.md"),
    "# Orchestration\n\n- Repo-name: repo-b\n",
  );
  const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync("git", ["init", "-q", repo], { env: gitEnv });
  execFileSync("git", ["init", "-q", other], { env: gitEnv });
  const ledger = join(home, "ledger.jsonl");
  const env: FailureEnv = {
    cwd: repo,
    assetsPath,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      PYTHONDONTWRITEBYTECODE: "1",
    },
    skillVersion: "0.144.6",
    durable: false,
    now: () => new Date(NOW),
  };
  return { dir, home, repo, other, assetsPath, ledger, env };
}

function compareHandled(t: TestContext, argv: (box: Box) => string[]): void {
  const box = makeBox(t);
  const args = argv(box);
  const actual = runFailureCommand(args, box.env);
  const expected = spawnSync("python3", ["-I", ORCH, "failure", ...args], {
    cwd: box.repo,
    env: box.env.env,
    encoding: "utf8",
  });
  assert.equal(actual.status, "handled", JSON.stringify(actual));
  assert.deepEqual(
    [actual.exitCode, actual.stdout, actual.stderr],
    [expected.status, expected.stdout, expected.stderr],
  );
}

void test("failure repeated --ref uses last value (parity with orch.py)", (t) => {
  compareHandled(t, (box) => [
    "--ref",
    "old-item",
    "--ref",
    "new-item",
    "--role",
    "implementer",
    "--dry-run",
    "--now",
    NOW,
    "--ledger",
    box.ledger,
    "boom",
  ]);
});

void test("failure repeated --role uses last valid value (parity with orch.py)", (t) => {
  compareHandled(t, (box) => [
    "--ref",
    "item-1",
    "--role",
    "reviewer",
    "--role",
    "implementer",
    "--dry-run",
    "--now",
    NOW,
    "--ledger",
    box.ledger,
    "boom",
  ]);
});

void test("failure repeated --repo and --repo-dir use last value (parity with orch.py)", (t) => {
  compareHandled(t, (box) => [
    "--ref",
    "item-1",
    "--role",
    "implementer",
    "--repo",
    box.repo,
    "--repo-dir",
    box.other,
    "--dry-run",
    "--now",
    NOW,
    "--ledger",
    box.ledger,
    "boom",
  ]);
});

void test("failure repeated --provider, --model, --run-id, --now use last value (parity)", (t) => {
  compareHandled(t, (box) => [
    "--ref",
    "item-1",
    "--role",
    "implementer",
    "--provider",
    "old-prov",
    "--provider",
    "claude",
    "--model",
    "old-model",
    "--model",
    "new-model",
    "--run-id",
    "run-1",
    "--run-id",
    "run-2",
    "--now",
    "2026-01-01T00:00:00Z",
    "--now",
    NOW,
    "--ledger",
    box.ledger,
    "boom",
  ]);
});

void test("failure repeated --ledger writes to last ledger (parity with orch.py)", (t) => {
  const box = makeBox(t);
  const first = join(box.home, "first.jsonl");
  const second = join(box.home, "second.jsonl");
  const args = [
    "--ref",
    "item-1",
    "--role",
    "implementer",
    "--ledger",
    first,
    "--ledger",
    second,
    "--now",
    NOW,
    "boom",
  ];
  const actual = runFailureCommand(args, box.env);
  assert.equal(actual.status, "handled", JSON.stringify(actual));
  assert.equal(actual.exitCode, 0);
  const rows = readFileSync(second, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.ref, "item-1");
});

void test("failure argparse errors and empty --ref match orch.py differentially", (t) => {
  const cases: { name: string; args: string[]; pyExit: number }[] = [
    {
      name: "invalid --role before valid --role",
      args: ["--ref", "item-1", "--role", "bogus", "--role", "implementer", "--dry-run", "boom"],
      pyExit: 2,
    },
    {
      name: "attached invalid --role=-x",
      args: ["--ref", "item-1", "--role=-x", "boom"],
      pyExit: 2,
    },
    {
      name: "empty --role",
      args: ["--ref", "item-1", "--role", "", "boom"],
      pyExit: 2,
    },
    {
      name: "missing flag value --provider",
      args: ["--ref", "item-1", "--role", "implementer", "boom", "--provider"],
      pyExit: 2,
    },
    {
      name: "missing flag value --repo-dir preserves raw flag name",
      args: ["--ref", "item-1", "--role", "implementer", "boom", "--repo-dir"],
      pyExit: 2,
    },
    {
      name: "missing flag value --repo uses --repo/--repo-dir label (F5)",
      args: ["--ref", "item-1", "--role", "implementer", "boom", "--repo"],
      pyExit: 2,
    },
    {
      name: "--repo followed by -x uses --repo/--repo-dir label (F5)",
      args: ["--ref", "item-1", "--role", "implementer", "--repo", "-x", "boom"],
      pyExit: 2,
    },
    {
      name: "--repo followed by --dry-run uses --repo/--repo-dir label (F5)",
      args: ["--ref", "item-1", "--role", "implementer", "--repo", "--dry-run", "boom"],
      pyExit: 2,
    },
    {
      name: "unattached dash value --ref -x",
      args: ["--ref", "-x", "--role", "implementer", "boom"],
      pyExit: 2,
    },
    {
      name: "unattached dash value --repo-dir -x",
      args: ["--ref", "item-1", "--role", "implementer", "--repo-dir", "-x", "boom"],
      pyExit: 2,
    },
    {
      name: "missing --ref",
      args: ["--role", "implementer", "--dry-run", "boom"],
      pyExit: 2,
    },
    {
      name: "empty --ref returns exit 1 action",
      args: ["--ref", "", "--role", "implementer", "--dry-run", "--now", NOW, "boom"],
      pyExit: 1,
    },
    {
      name: "0 positionals reports missing message",
      args: ["--ref", "item-1", "--role", "implementer", "--dry-run"],
      pyExit: 2,
    },
    {
      name: "missing message and --ref",
      args: [],
      pyExit: 2,
    },
    {
      name: "2 positionals reports unrecognized extra",
      args: ["--ref", "item-1", "--role", "implementer", "--dry-run", "a", "b"],
      pyExit: 2,
    },
    {
      name: "unsupported long flag",
      args: ["--ref", "item-1", "--role", "implementer", "--bogus", "boom"],
      pyExit: 2,
    },
    {
      name: "unsupported long flag with value",
      args: ["--ref", "item-1", "--role", "implementer", "--bogus=1", "boom"],
      pyExit: 2,
    },
    {
      name: "unsupported short flag omits help line",
      args: ["--ref", "item-1", "--role", "implementer", "-x", "boom"],
      pyExit: 2,
    },
    {
      name: "typo long flag includes did-you-mean hint",
      args: ["--ref", "item-1", "--role", "implementer", "--prvider", "boom"],
      pyExit: 2,
    },
    {
      name: "missing --ref with unknown long flag appends hint",
      args: ["--bogus", "boom"],
      pyExit: 2,
    },
    {
      name: "missing --ref with typo long flag appends did-you-mean",
      args: ["--prvider", "boom"],
      pyExit: 2,
    },
    {
      name: "missing --ref with unknown short flag omits unrecognized line",
      args: ["-x", "boom"],
      pyExit: 2,
    },
    {
      name: "extra positional and unknown long flag both reported",
      args: ["--ref", "item-1", "--role", "implementer", "a", "b", "--aaa"],
      pyExit: 2,
    },
    {
      name: "typo --repo-dri does not suggest suppressed --repo-dir (N3)",
      args: ["--repo-dri", "/x", "--ref", "item-1", "--role", "implementer", "--dry-run", "boom"],
      pyExit: 2,
    },
    {
      name: "--select with dash-space value and missing --ref matches Python (N5)",
      args: ["--select", "--foo bar", "boom"],
      pyExit: 2,
    },
    {
      name: "--select=--foo with missing --ref matches Python (R3-2)",
      args: ["--select=--foo", "boom"],
      pyExit: 2,
    },
    {
      name: "--select=-5 with missing --ref matches Python (R3-2)",
      args: ["--select=-5", "boom"],
      pyExit: 2,
    },
    {
      name: "--select '-x y' with missing --ref matches Python (R3-2)",
      args: ["--select", "-x y", "boom"],
      pyExit: 2,
    },
    {
      name: "--select '--foo bar' --zzz with missing --ref preserves order (R3-2)",
      args: ["--select", "--foo bar", "--zzz", "boom"],
      pyExit: 2,
    },
    {
      name: "--select '--foo bar' --select 'ok x' with missing --ref keeps first (R3-2)",
      args: ["--select", "--foo bar", "--select", "ok x", "boom"],
      pyExit: 2,
    },
  ];
  for (const tc of cases) {
    const box = makeBox(t);
    const actual = runFailureCommand(tc.args, box.env);
    const expected = spawnSync("python3", ["-I", ORCH, "failure", ...tc.args], {
      cwd: box.repo,
      env: box.env.env,
      encoding: "utf8",
    });
    assert.equal(expected.status, tc.pyExit, `${tc.name}: unexpected Python exit`);
    assert.equal(actual.status, "handled", `${tc.name}: got ${JSON.stringify(actual)}`);
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [
        expected.status,
        expected.stdout,
        expected.stderr.replaceAll(`see python3 ${ORCH} failure --help`, "see orch failure --help"),
      ],
      tc.name,
    );
  }
});

void test("failure defers on remaining fail-closed flags and empty paths", (t) => {
  const box = makeBox(t);
  const cases: { name: string; args: string[]; pyExit: number }[] = [
    {
      name: "empty --repo before valid --repo",
      args: [
        "--ref",
        "item-1",
        "--role",
        "implementer",
        "--repo",
        "",
        "--repo",
        box.repo,
        "--dry-run",
        "boom",
      ],
      pyExit: 1,
    },
    {
      name: "empty --ledger before valid --ledger",
      args: [
        "--ref",
        "item-1",
        "--role",
        "implementer",
        "--ledger",
        "  ",
        "--ledger",
        box.ledger,
        "--dry-run",
        "boom",
      ],
      pyExit: 1,
    },
    {
      name: "ASCII control whitespace \\x1c --ledger before valid --ledger",
      args: [
        "--ref",
        "item-1",
        "--role",
        "implementer",
        "--ledger",
        "\x1c",
        "--ledger",
        box.ledger,
        "--dry-run",
        "boom",
      ],
      pyExit: 1,
    },
    {
      name: "Unicode whitespace \\u0085 --ledger before valid --ledger",
      args: [
        "--ref",
        "item-1",
        "--role",
        "implementer",
        "--ledger",
        "\u0085",
        "--ledger",
        box.ledger,
        "--dry-run",
        "boom",
      ],
      pyExit: 1,
    },
    {
      name: "empty --assets before valid --assets",
      args: [
        "--ref",
        "item-1",
        "--role",
        "implementer",
        "--assets",
        "",
        "--assets",
        box.assetsPath,
        "--dry-run",
        "boom",
      ],
      pyExit: 1,
    },
    {
      name: "URL --ref before plain --ref (TS stays fail-closed)",
      args: [
        "--ref",
        "https://example.com/item",
        "--ref",
        "item-1",
        "--role",
        "implementer",
        "--dry-run",
        "boom",
      ],
      pyExit: 0,
    },
    {
      name: "missing custom catalog defers before reading the failure ledger",
      args: [
        "--ref",
        "item-1",
        "--role",
        "implementer",
        "--catalog",
        join(box.home, "c.yaml"),
        "--dry-run",
        "boom",
      ],
      pyExit: 1,
    },
    {
      name: "unported --help",
      args: ["--help"],
      pyExit: 0,
    },
    {
      name: "unported -h",
      args: ["-h"],
      pyExit: 0,
    },
    {
      name: "unported -hx (F7)",
      args: ["-hx"],
      pyExit: 0,
    },
    {
      name: "unported -h=1 (F7)",
      args: ["-h=1"],
      pyExit: 2,
    },
    {
      name: "close --role typo implementr defers for did-you-mean (F4)",
      args: ["--ref", "item-1", "--role", "implementr", "--dry-run", "boom"],
      pyExit: 2,
    },
    {
      name: "close --role typo Reviewer defers for did-you-mean (F4)",
      args: ["--ref", "item-1", "--role", "Reviewer", "--dry-run", "boom"],
      pyExit: 2,
    },
    {
      name: "close --role typo review defers for did-you-mean (F4)",
      args: ["--ref", "item-1", "--role", "review", "--dry-run", "boom"],
      pyExit: 2,
    },
    {
      name: "close --role typo implement defers for did-you-mean (F4)",
      args: ["--ref", "item-1", "--role", "implement", "--dry-run", "boom"],
      pyExit: 2,
    },
    {
      name: "missing --repo dir with empty --ref defers before exit 1 (F6)",
      args: [
        "--ref",
        "",
        "--repo",
        join(box.home, "does-not-exist-f6"),
        "--role",
        "implementer",
        "boom",
      ],
      pyExit: 2,
    },
    {
      name: "dash message with whitespace defers (F2)",
      args: ["--ref", "item-1", "--role", "implementer", "--dry-run", "-foo bar"],
      pyExit: 0,
    },
    {
      name: "double-dash message with whitespace defers (F2)",
      args: ["--ref", "item-1", "--role", "implementer", "--dry-run", "--bogus x"],
      pyExit: 0,
    },
    {
      name: "negative number message defers (F2)",
      args: ["--ref", "item-1", "--role", "implementer", "--dry-run", "-5"],
      pyExit: 0,
    },
    {
      name: "--ref with negative number defers (F2)",
      args: ["--ref", "-5", "--role", "implementer", "--dry-run", "boom"],
      pyExit: 0,
    },
    {
      name: "--ref with dash and whitespace defers (F2)",
      args: ["--ref", "-foo bar", "--role", "implementer", "--dry-run", "boom"],
      pyExit: 0,
    },
    {
      name: "--provider with dash and whitespace defers (F2)",
      args: ["--ref", "item-1", "--provider", "-a b", "--role", "implementer", "--dry-run", "boom"],
      pyExit: 0,
    },
    {
      name: "non-ASCII dash token defers (F2)",
      args: ["--ref", "item-1", "--role", "implementer", "--dry-run", "--é"],
      pyExit: 2,
    },
    {
      name: "attached dash value on --provider=-x",
      args: ["--ref", "item-1", "--role", "implementer", "--provider=-x", "--dry-run", "boom"],
      pyExit: 0,
    },
    {
      name: "lone dash value on --ref -",
      args: ["--ref", "-", "--role", "implementer", "--dry-run", "boom"],
      pyExit: 0,
    },
    {
      name: "abbreviated long option --prov",
      args: ["--ref", "item-1", "--role", "implementer", "--prov", "claude", "--dry-run", "boom"],
      pyExit: 0,
    },
    {
      name: "end-of-options separator --",
      args: ["--ref", "item-1", "--role", "implementer", "--dry-run", "--", "-msg"],
      pyExit: 0,
    },
    {
      name: "--select with negative number -5 defers (N2)",
      args: ["--select", "-5", "--ref", "item-1", "--role", "implementer", "--dry-run", "boom"],
      pyExit: 0,
    },
    {
      name: "--select with negative decimal -.5 defers (N2)",
      args: ["--select", "-.5", "--ref", "item-1", "--role", "implementer", "--dry-run", "boom"],
      pyExit: 0,
    },
    {
      name: "token starting with -= defers (N6)",
      args: ["-=", "--ref", "item-1", "--role", "implementer", "--dry-run", "boom"],
      pyExit: 2,
    },
    {
      name: "token starting with -=foo defers (N6)",
      args: ["-=foo", "--ref", "item-1", "--role", "implementer", "--dry-run", "boom"],
      pyExit: 2,
    },
  ];
  for (const tc of cases) {
    const actual = runFailureCommand(tc.args, box.env);
    if (!tc.name.startsWith("missing custom catalog")) {
      assert.equal(actual.status, "handled", `${tc.name}: ${JSON.stringify(actual)}`);
      assert.equal(
        actual.exitCode,
        tc.name.startsWith("missing --repo dir") ? 1 : tc.pyExit,
        tc.name,
      );
      if (tc.pyExit === 0) assert.notEqual(actual.stdout, "");
      else if (tc.name.startsWith("missing --repo dir"))
        assert.ok(actual.stdout.includes("existing directory"));
      else if (tc.pyExit === 1) assert.ok(actual.stdout.includes("requires a non-empty path"));
      else assert.ok(actual.stderr.includes("error:"));
      continue;
    }
    assert.equal(
      actual.status,
      "defer",
      `${tc.name}: expected defer, got ${JSON.stringify(actual)}`,
    );
    const expected = spawnSync("python3", ["-I", ORCH, "failure", ...tc.args], {
      cwd: box.repo,
      env: box.env.env,
      encoding: "utf8",
    });
    assert.equal(
      expected.status,
      tc.pyExit,
      `${tc.name}: unexpected Python exit ${expected.status}: ${expected.stderr}`,
    );
  }
});

void test("failure sanitizes --ref* URLs before emitting errors so secrets never leak (F1)", (t) => {
  const box = makeBox(t);
  const url = "https://user:s3cret@h/x/1";
  const cases: { name: string; args: string[]; pyExit: number }[] = [
    { name: "--reff= URL", args: [`--reff=${url}`, "boom"], pyExit: 2 },
    { name: "--refs= URL", args: [`--refs=${url}`, "boom"], pyExit: 2 },
    { name: "spaced --reff URL", args: ["--reff", url, "boom"], pyExit: 2 },
    {
      name: "--role bogus before --ref URL",
      args: ["--role", "bogus", "--ref", url, "boom"],
      pyExit: 2,
    },
    { name: "--now before --ref URL", args: ["--now", "--ref", url, "boom"], pyExit: 2 },
    {
      name: "--ref= URL with --role bogus",
      args: [`--ref=${url}`, "--role", "bogus", "boom"],
      pyExit: 2,
    },
    {
      name: "--role bogus with --re= URL (N4)",
      args: ["--role", "bogus", `--re=${url}`, "boom"],
      pyExit: 2,
    },
    {
      name: "--role bogus with --r= URL (N4)",
      args: ["--role", "bogus", `--r=${url}`, "boom"],
      pyExit: 2,
    },
  ];
  for (const tc of cases) {
    const actual = runFailureCommand(tc.args, box.env);
    assert.equal(actual.status, "handled", `${tc.name}: got ${JSON.stringify(actual)}`);
    assert.equal(actual.exitCode, 2, tc.name);
    assert.ok(!actual.stdout.includes("s3cret"), tc.name);
    assert.ok(!actual.stderr.includes("s3cret"), tc.name);
    const expected = spawnSync("python3", ["-I", ORCH, "failure", ...tc.args], {
      cwd: box.repo,
      env: box.env.env,
      encoding: "utf8",
    });
    assert.equal(expected.status, tc.pyExit, `${tc.name}: ${expected.stderr}`);
    assert.ok(!expected.stdout.includes("s3cret"), `${tc.name}: stdout leaked secret`);
    assert.ok(!expected.stderr.includes("s3cret"), `${tc.name}: stderr leaked secret`);
  }
});
