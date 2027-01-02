import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { runReviewRoundCommand } from "../../src/commands/review/review-round-cli.ts";
import { LINEAGE_ACTIONS, openStateStore } from "../../src/state-store/entry.ts";

const ORCH_PY = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const CLI_TS = join(import.meta.dirname, "../../src/cli.ts");
const REPAIR =
  "the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";
const NOW = "2026-12-25T10:00:00Z";
const PATH_ENV = process.env.PATH ?? "/usr/bin:/bin";
const SEED = [
  "--ref",
  "github.com/acme/demo#7",
  "--run-id",
  "r0",
  "--result",
  "clean",
  "--evidence",
  "checks:green",
];

type RunOut = {
  readonly exit: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly ledger: Buffer;
  readonly gates: Buffer | null;
};

const makeEnv = (home: string, assets: string, extra: Record<string, string> = {}) => ({
  PATH: PATH_ENV,
  HOME: home,
  CODEX_HOME: join(home, ".codex"),
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  XDG_STATE_HOME: join(home, ".local/state"),
  AGENT_ORCHESTRATION_ASSETS: assets,
  AO_HOST_ID: "host-cbw",
  AO_LEDGER_INDEX: "0",
  LANG: "C.UTF-8",
  PYTHONDONTWRITEBYTECODE: "1",
  ...extra,
});

const maskIdem = (buf: Buffer): Buffer =>
  Buffer.from(
    buf
      .toString("utf8")
      .replaceAll(/"idempotency_key":"[0-9a-f]{32}"/gu, '"idempotency_key":"<id>"'),
    "utf8",
  );

function assertDiffParity(py: RunOut, ts: RunOut, wantTsStderr: string): void {
  assert.equal(py.exit, 0, `${py.stdout.toString()}${py.stderr.toString()}`);
  assert.equal(ts.exit, py.exit, `${ts.stdout.toString()}${ts.stderr.toString()}`);
  assert.ok(py.stderr.equals(Buffer.alloc(0)), py.stderr.toString());
  assert.ok(
    ts.stderr.equals(Buffer.from(wantTsStderr, "utf8")),
    `actual=${JSON.stringify(ts.stderr.toString())} expect=${JSON.stringify(wantTsStderr)}`,
  );
  assert.ok(py.stdout.equals(ts.stdout), "stdout bytes diverged");
  assert.ok(maskIdem(py.ledger).equals(maskIdem(ts.ledger)), "ledger row bytes diverged");
  assert.deepEqual(
    py.gates === null ? null : Buffer.from(py.gates),
    ts.gates === null ? null : Buffer.from(ts.gates),
    "gates bytes diverged",
  );
}

function makeFixture(root: string) {
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const gitEnv = {
    PATH: PATH_ENV,
    HOME: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_AUTHOR_DATE: NOW,
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_COMMITTER_DATE: NOW,
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, env: gitEnv, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "--template=");
  git("remote", "add", "origin", "https://github.com/acme/demo.git");
  writeFileSync(join(repo, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "app.ts"), "export const v = 2;\n");
  git("add", "-A");
  git("commit", "-qm", "change");
  const head = git("rev-parse", "HEAD");

  const home = join(root, "home");
  const cfg = join(home, ".config/agent-orchestration");
  const stateDir = join(home, ".local/state/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const assets = join(cfg, "assets.yaml");
  const ledger = join(cfg, "ledger.jsonl");
  const gatesPath = `${ledger}.gates.json`;
  writeFileSync(assets, "preferences:\n  runtime:\n    engine: ts\n");
  const full = (args: readonly string[]) => [
    "review-round",
    "--repo-dir",
    repo,
    "--ledger",
    ledger,
    "--base",
    base,
    "--head",
    head,
    "--now",
    NOW,
    ...args,
  ];
  const pyEnv = makeEnv(home, assets, { _AO_HANDED_OFF: "1" });
  writeFileSync(ledger, "");
  const seedRes = spawnSync("python3", [ORCH_PY, ...full(SEED)], { cwd: repo, env: pyEnv });
  assert.equal(seedRes.status, 0, seedRes.stderr.toString());
  const seedLedger = readFileSync(ledger);
  const seedGates = existsSync(gatesPath) ? readFileSync(gatesPath) : null;
  const snap = (res: { exit: number | null; stdout: Buffer; stderr: Buffer }): RunOut => ({
    ...res,
    ledger: readFileSync(ledger),
    gates: existsSync(gatesPath) ? readFileSync(gatesPath) : null,
  });
  const runPair = (
    argv: readonly string[],
    opts: {
      readonly seeded?: boolean;
      readonly tsEnv?: Record<string, string>;
      readonly inProcessTs?: boolean;
    } = {},
  ): readonly [RunOut, RunOut] => {
    const reset = () => {
      writeFileSync(ledger, opts.seeded === true ? seedLedger : "");
      if (opts.seeded === true && seedGates !== null) writeFileSync(gatesPath, seedGates);
      else rmSync(gatesPath, { force: true });
    };
    reset();
    const pyRes = spawnSync("python3", [ORCH_PY, ...full(argv)], { cwd: repo, env: pyEnv });
    const py = snap({ exit: pyRes.status, stdout: pyRes.stdout, stderr: pyRes.stderr });
    reset();
    const tsEnv = makeEnv(home, assets, { AO_ENGINE: "ts", ...opts.tsEnv });
    const tsArgs = full(argv);
    const tsOut =
      opts.inProcessTs === true
        ? (() => {
            const res = runReviewRoundCommand(tsArgs.slice(1), { cwd: repo, env: tsEnv, home });
            assert.equal(res.status, "handled");
            return {
              exit: res.exitCode,
              stdout: Buffer.from(res.stdout, "utf8"),
              stderr: Buffer.from(res.stderr, "utf8"),
            };
          })()
        : (() => {
            const r = spawnSync(process.execPath, [CLI_TS, ...tsArgs], { cwd: repo, env: tsEnv });
            return { exit: r.status, stdout: r.stdout, stderr: r.stderr };
          })();
    return [py, snap(tsOut)];
  };
  return { stateDir, runPair };
}

void test("D-certified-blobs-warning differential parity across failure warnings, QUIET modes, ineligible rounds, and negative controls", () => {
  const decl = JSON.parse(
    readFileSync(join(import.meta.dirname, "deliberate-diffs.json"), "utf8"),
  ) as { gate_exceptions: { id: string; ref: string; commands: string[]; rule: string }[] };
  const entry = decl.gate_exceptions.find((e) => e.id === "D-certified-blobs-warning");
  assert.ok(entry !== undefined && entry.ref === "#617");
  assert.deepEqual(entry.commands, ["review-round"]);
  assert.ok(entry.rule.includes("certified-blobs-warning.process.test.ts"));

  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-cbw-")));
  try {
    const { stateDir, runPair } = makeFixture(root);
    const clean = [
      "--ref",
      "github.com/acme/demo#7",
      "--run-id",
      "r1",
      "--result",
      "clean",
      "--evidence",
      "checks:green",
    ];
    const findings = [
      "--ref",
      "github.com/acme/demo#7",
      "--run-id",
      "r1",
      "--result",
      "findings",
      "--finding-class",
      "follow-up=1",
      "--evidence",
      "checks:green",
    ];
    const writeFailDb = join(stateDir, "write-fail.sqlite");
    const wfStore = openStateStore(writeFailDb, { nowMs: 1 });
    wfStore.db.exec(
      "CREATE TRIGGER fail_cert BEFORE INSERT ON certified_blobs BEGIN SELECT RAISE(ABORT, 'ro'); END",
    );
    wfStore.close();
    chmodSync(writeFailDb, 0o600);
    const brokenDb = join(stateDir, "broken.sqlite");
    writeFileSync(brokenDb, "not a database\n", { mode: 0o600 });
    const lockedDb = join(stateDir, "locked.sqlite");
    const lkStore = openStateStore(lockedDb, { nowMs: 1 });
    lkStore.close();
    chmodSync(lockedDb, 0o600);

    const writeFailWarn = `certified blobs not recorded (the state store write failed); ${REPAIR}\n`;
    const [wfPy, wfTs] = runPair(clean, { tsEnv: { AO_DAEMON_STATE_STORE: writeFailDb } });
    assertDiffParity(wfPy, wfTs, writeFailWarn);
    assertDiffParity(
      ...runPair(clean, { seeded: true, tsEnv: { AO_DAEMON_STATE_STORE: brokenDb } }),
      `certified blobs not recorded (the state store cannot be opened); action: ${LINEAGE_ACTIONS.unreadable}\n`,
    );
    const locker = new DatabaseSync(lockedDb);
    locker.exec("BEGIN EXCLUSIVE");
    try {
      assertDiffParity(
        ...runPair(clean, { seeded: true, tsEnv: { AO_DAEMON_STATE_STORE: lockedDb } }),
        `certified blobs not recorded (the state store is locked); ${REPAIR}; action: ${LINEAGE_ACTIONS.locked}\n`,
      );
    } finally {
      try {
        locker.exec("ROLLBACK");
      } finally {
        locker.close();
      }
    }
    assertDiffParity(
      ...runPair(clean, {
        seeded: true,
        tsEnv: { AO_DAEMON_STATE_STORE: writeFailDb, AO_NO_DAEMON: "1" },
      }),
      "",
    );
    assertDiffParity(
      ...runPair(clean, {
        seeded: true,
        tsEnv: { AO_DAEMON_STATE_STORE: writeFailDb, AO_ENGINE: "python" },
        inProcessTs: true,
      }),
      "",
    );
    assertDiffParity(...runPair(clean, { seeded: true, tsEnv: { AO_DAEMON_STATE_STORE: "" } }), "");
    assertDiffParity(
      ...runPair(SEED, { seeded: true, tsEnv: { AO_DAEMON_STATE_STORE: writeFailDb } }),
      "",
    );
    assertDiffParity(
      ...runPair(findings, { seeded: true, tsEnv: { AO_DAEMON_STATE_STORE: writeFailDb } }),
      "",
    );

    const parsed = JSON.parse(wfTs.ledger.toString("utf8").trim()) as Record<string, unknown>;
    const reordered = `${JSON.stringify(Object.fromEntries(Object.entries(parsed).reverse()))}\n`;
    assert.throws(() =>
      assertDiffParity(
        wfPy,
        { ...wfTs, stderr: Buffer.from(`${writeFailWarn}x\n`) },
        writeFailWarn,
      ),
    );
    assert.throws(() =>
      assertDiffParity(wfPy, { ...wfTs, stdout: Buffer.from("altered\n") }, writeFailWarn),
    );
    assert.throws(() => assertDiffParity(wfPy, { ...wfTs, exit: 1 }, writeFailWarn));
    assert.throws(() =>
      assertDiffParity(wfPy, { ...wfTs, ledger: Buffer.from(reordered) }, writeFailWarn),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
