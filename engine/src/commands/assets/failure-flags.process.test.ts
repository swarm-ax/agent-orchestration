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

void test("failure defers when an earlier repeated flag is invalid or empty", (t) => {
  const box = makeBox(t);
  const cases: { name: string; args: string[]; pyExit: number }[] = [
    {
      name: "invalid --role before valid --role",
      args: ["--ref", "item-1", "--role", "bogus", "--role", "implementer", "--dry-run", "boom"],
      pyExit: 2,
    },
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
      name: "unported --catalog",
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
  ];
  for (const tc of cases) {
    const actual = runFailureCommand(tc.args, box.env);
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
