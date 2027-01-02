// Core-RR2 Slice A: differential process parity tests for merge-resolution delta recovery
// and cross-base merge history resolution (`AO_ENGINE=ts AO_ALLOW_PYTHON=0` vs `AO_ENGINE=python`).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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
import { after, test } from "node:test";

import { refIdentity } from "../ledger/attempt.ts";
import type { Row } from "./projection.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const CLI = join(ROOT, "engine/src/cli.ts");
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-rr2-mrs-diff-")));
after(() => rmSync(TEMP, { recursive: true, force: true, maxRetries: 3 }));

const GIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  LC_ALL: "C.UTF-8",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_AUTHOR_DATE: "2026-12-20T00:00:00Z",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_COMMITTER_DATE: "2026-12-20T00:00:00Z",
};

const TEST_CATALOG =
  "models:\n  - id: impl-a\n    family: fam-a\n  - id: rev-b\n    family: fam-b\n";

const seed = (rows: readonly Row[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");

const revRow = (ref: string, runId: string, base: string, head: string, extra: Row = {}): Row => ({
  event: "review-round",
  repo: "demo",
  ref,
  run_id: runId,
  role: "reviewer",
  provider: "p2",
  model: "rev-b",
  effort: "high",
  family: "fam-b",
  implementer: "impl-a",
  author_family: "fam-a",
  relation: "cross-family",
  result: "clean",
  base,
  head,
  dirty: false,
  evidence: ["ev0"],
  ts: "2026-12-25T09:05:00+00:00",
  ref_identity: refIdentity("demo", ref),
  ...extra,
});

const FINDING: Row = { result: "findings", finding_classes: { security: 1 } };

function makeSandbox(name: string, seedText: string) {
  const root = join(TEMP, `sb-${name}`);
  const home = join(root, "home");
  const cfg = join(home, ".config/agent-orchestration");
  const codexHome = join(root, "codex");
  const claudeDir = join(root, "claude");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  const [assets, ledger, catalog] = [
    join(cfg, "assets.yaml"),
    join(cfg, "ledger.jsonl"),
    join(cfg, "catalog.yaml"),
  ];
  writeFileSync(assets, "preferences:\n  review:\n    max_rounds: 5\n");
  writeFileSync(ledger, seedText);
  writeFileSync(catalog, TEST_CATALOG);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    LC_ALL: "C.UTF-8",
    HOME: home,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeDir,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-rr2-mrs",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { home, assets, ledger, catalog, env };
}

const readRows = (ledger: string): Row[] =>
  !existsSync(ledger)
    ? []
    : readFileSync(ledger, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => {
          const { idempotency_key: _k, ref_shadow: _s, ...rest } = JSON.parse(l) as Row;
          return rest;
        });

function buildFixtureRepo() {
  const cwd = join(TEMP, "repo");
  mkdirSync(cwd, { recursive: true });
  const tryGit = (...args: string[]) =>
    spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  const git = (...args: string[]) => {
    const res = tryGit(...args);
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const commit = (files: Readonly<Record<string, string>>, msg: string) => {
    for (const [f, body] of Object.entries(files)) writeFileSync(join(cwd, f), body);
    git("add", "-A");
    git("commit", "-qm", msg);
    return git("rev-parse", "HEAD");
  };
  const emptyCommit = (msg: string) => {
    git("commit", "--allow-empty", "-qm", msg);
    return git("rev-parse", "HEAD");
  };
  const mergeAuto = (target: string, msg: string) => {
    git("merge", "--no-ff", "-qm", msg, target);
    return git("rev-parse", "HEAD");
  };
  const mergeConflict = (target: string, file: string, resolved: string, msg: string) => {
    assert.notEqual(tryGit("merge", "--no-ff", "-m", msg, target).status, 0);
    writeFileSync(join(cwd, file), resolved);
    git("add", file);
    git("commit", "--no-edit");
    return git("rev-parse", "HEAD");
  };

  git("init", "-q", "-b", "main", "--template=");
  const b0 = commit(
    {
      "AGENTS.md": "## Orchestration\n- Repo-name: demo\n",
      "app.ts": "export const v = 1;\n",
      "other.ts": "export const o = 1;\n",
      "shared.txt": "s0\n",
      "unrelated.ts": "export const u = 1;\n",
    },
    "b0",
  );
  // Advance main twice without conflicting with app.ts
  const b1 = commit({ "other.ts": "export const o = 2;\n" }, "b1");
  const b2 = commit({ "other.ts": "export const o = 3;\n" }, "b2");

  // Feature branch off b0 touching app.ts
  git("checkout", "-qb", "feat", b0);
  const h1 = commit({ "app.ts": "export const v = 2;\n" }, "h1");
  // Auto-merge b1 onto h1 -> m1
  const m1 = mergeAuto(b1, "m1");
  // Empty commit after m1
  git("checkout", "-qb", "feat-empty", m1);
  const m1Empty = emptyCommit("m1-empty");
  // Non-substantive (whitespace-only) commit after m1
  git("checkout", "-qb", "feat-ws", m1);
  const m1Ws = commit({ "app.ts": "export  const  v  =  2;\n" }, "m1-ws");
  // Real fix commit on app.ts after m1
  git("checkout", "-qb", "feat-fix", m1);
  const m1Fix = commit({ "app.ts": "export const v = 3;\n" }, "m1-fix");
  // Unrelated file commit after m1 (does not touch app.ts)
  git("checkout", "-qb", "feat-unrel", m1);
  const m1Unrel = commit({ "unrelated.ts": "export const u = 2;\n" }, "m1-unrel");
  // Reverted fix after m1 (app.ts back to b1 content -> not in diff b1..m1Revert)
  git("checkout", "-qb", "feat-revert", m1);
  const m1Revert = commit({ "app.ts": "export const v = 1;\n" }, "m1-revert");

  // Chained auto-merge: m1 -> merge b2 = m2 -> empty / fix
  git("checkout", "-qb", "feat-chain", m1);
  const m2 = mergeAuto(b2, "m2");
  git("checkout", "-qb", "feat-chain-empty", m2);
  const m2Empty = emptyCommit("m2-empty");
  git("checkout", "-qb", "feat-chain-fix", m2);
  const m2Fix = commit({ "app.ts": "export const v = 4;\n" }, "m2-fix");

  // Conflict merge branch: b0 -> bConf (edits shared.txt) vs hConf1 (edits shared.txt)
  git("checkout", "-qb", "main-conf", b0);
  const bConf = commit({ "shared.txt": "main-conf\n" }, "bConf");
  git("checkout", "-qb", "feat-conf", b0);
  const hConf1 = commit({ "shared.txt": "feat-conf\n" }, "hConf1");
  const mConf = mergeConflict(bConf, "shared.txt", "resolved-conf\n", "mConf");
  const mConfFix = commit({ "shared.txt": "resolved-conf-fix\n" }, "mConf-fix");

  // Pure linear rebase (non-merge cross-base regression control)
  git("checkout", "-qb", "feat-rebase", b1);
  const reb1 = commit({ "app.ts": "export const v = 2;\n" }, "h1-rebased");
  const reb1Empty = emptyCommit("reb1-empty");

  return {
    cwd,
    b0,
    b1,
    b2,
    h1,
    m1,
    m1Empty,
    m1Ws,
    m1Fix,
    m1Unrel,
    m1Revert,
    m2,
    m2Empty,
    m2Fix,
    bConf,
    hConf1,
    mConf,
    mConfFix,
    reb1,
    reb1Empty,
  };
}

const fx = buildFixtureRepo();

function compareCli(
  label: string,
  seedRows: readonly Row[],
  argv: readonly string[],
  expect: { readonly rc: number; readonly contains?: readonly string[] },
) {
  const seedText = seed(seedRows);
  const [sbTs, sbPy] = [makeSandbox(`${label}-ts`, seedText), makeSandbox(`${label}-py`, seedText)];
  const tail = (sb: ReturnType<typeof makeSandbox>) => [
    ...argv,
    "--repo-dir",
    fx.cwd,
    "--ledger",
    sb.ledger,
    "--catalog",
    sb.catalog,
    "--now",
    "2026-12-25T10:00:00Z",
  ];
  const ts = spawnSync(process.execPath, [CLI, "review-round", ...tail(sbTs)], {
    cwd: fx.cwd,
    env: { ...sbTs.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
    encoding: "utf8",
  });
  const py = spawnSync("python3", ["-B", ORCH, "review-round", ...tail(sbPy)], {
    cwd: fx.cwd,
    env: { ...sbPy.env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
  const norm = (text: string, sb: ReturnType<typeof makeSandbox>) =>
    text.replaceAll(sb.ledger, "<L>").replaceAll(sb.catalog, "<C>").replaceAll(sb.assets, "<A>");
  const tsOut = norm(ts.stdout, sbTs);
  const pyOut = norm(py.stdout, sbPy);
  const tsErr = norm(ts.stderr, sbTs);
  const pyErr = norm(py.stderr, sbPy);
  assert.equal(
    ts.status,
    py.status,
    `${label}: rc mismatch\nTS rc=${String(ts.status)} out:\n${tsOut}\nerr:\n${tsErr}\nPY rc=${String(py.status)} out:\n${pyOut}\nerr:\n${pyErr}`,
  );
  assert.equal(tsOut, pyOut, `${label}: stdout mismatch`);
  assert.equal(tsErr, pyErr, `${label}: stderr mismatch`);
  assert.equal(ts.status, expect.rc, `${label}: expected rc=${expect.rc}\n${tsOut}\n${tsErr}`);
  for (const needle of expect.contains ?? [])
    assert.ok(tsOut.includes(needle), `${label}: expected stdout to include ${needle}\n${tsOut}`);
  if (expect.rc !== 0) {
    assert.equal(
      readFileSync(sbTs.ledger, "utf8"),
      seedText,
      `${label}: TS must not mutate ledger on failure`,
    );
  }
  assert.deepEqual(readRows(sbTs.ledger), readRows(sbPy.ledger), `${label}: ledger rows mismatch`);
}

const roundArgv = (
  ref: string,
  base: string,
  head: string,
  extra: readonly string[],
  result = "clean",
) => [
  "--ref",
  ref,
  "--run-id",
  "r2",
  "--result",
  result,
  "--base",
  base,
  "--head",
  head,
  "--evidence",
  "ev2",
  ...extra,
];

void test("delta recovery: pending single merge-resolution on empty delta (status 0) matches Python", () => {
  const ref = "feat-301";
  compareCli(
    "delta-pending-empty",
    [revRow(ref, "r1", fx.b0, fx.h1, FINDING), revRow(ref, "r-m1", fx.b1, fx.m1)],
    roundArgv(ref, fx.b1, fx.m1Empty, ["--delta-from", fx.m1, "--resolves", "r1"]),
    {
      rc: 1,
      contains: [
        `delta ${fx.m1}..${fx.m1Empty} is empty; cannot resolve r1 from this delta;`,
        `review the merge resolution with git -C ${fx.cwd} --no-replace-objects show --remerge-diff`,
        `--merge-from ${fx.b0}..${fx.h1}`,
        `; then verify the fixes with a full review:`,
        "--resolves r1",
      ],
    },
  );
});

void test("delta recovery: pending single merge-resolution on non-substantive delta (status 1) matches Python", () => {
  const ref = "feat-302";
  compareCli(
    "delta-pending-ws",
    [revRow(ref, "r1", fx.b0, fx.h1, FINDING), revRow(ref, "r-m1", fx.b1, fx.m1)],
    roundArgv(ref, fx.b1, fx.m1Ws, ["--delta-from", fx.m1, "--resolves", "r1"]),
    {
      rc: 1,
      contains: [
        `delta ${fx.m1}..${fx.m1Ws} does not substantively cover pre-merge finding`,
        `--merge-from ${fx.b0}..${fx.h1}`,
        "; then verify the fixes with a full review:",
        "--resolves r1",
      ],
    },
  );
});

void test("delta recovery: pending chained two-merge resolution emits both steps in order", () => {
  const ref = "feat-303";
  compareCli(
    "delta-pending-chain",
    [revRow(ref, "r1", fx.b0, fx.h1, FINDING), revRow(ref, "r-m2", fx.b2, fx.m2)],
    roundArgv(ref, fx.b2, fx.m2Empty, ["--delta-from", fx.m2, "--resolves", "r1"]),
    {
      rc: 1,
      contains: [
        `--merge-from ${fx.b0}..${fx.h1}`,
        `--merge-from ${fx.b1}..${fx.m1}`,
        "--resolves r1",
      ],
    },
  );
});

void test("delta recovery: multiple cross-base findings preserve deterministic order", () => {
  const ref = "feat-304";
  compareCli(
    "delta-pending-multi",
    [
      revRow(ref, "r1a", fx.b0, fx.h1, FINDING),
      revRow(ref, "r1b", fx.b1, fx.m1, FINDING),
      revRow(ref, "r-m2", fx.b2, fx.m2),
    ],
    roundArgv(ref, fx.b2, fx.m2Empty, [
      "--delta-from",
      fx.m2,
      "--resolves",
      "r1b",
      "--resolves",
      "r1a",
    ]),
    {
      rc: 1,
      contains: [
        "cannot resolve r1b, r1a from this delta;",
        `--merge-from ${fx.b0}..${fx.h1}`,
        `--merge-from ${fx.b1}..${fx.m1}`,
        "--resolves r1b --resolves r1a",
      ],
    },
  );
});

void test("delta recovery: non-merge cross-base empty delta omits merge advice and matches Python", () => {
  const ref = "feat-305";
  compareCli(
    "delta-rebased-empty",
    [revRow(ref, "r1", fx.b0, fx.h1, FINDING), revRow(ref, "r-reb", fx.b1, fx.reb1)],
    roundArgv(ref, fx.b1, fx.reb1Empty, ["--delta-from", fx.reb1, "--resolves", "r1"]),
    {
      rc: 1,
      contains: [
        `delta ${fx.reb1}..${fx.reb1Empty} is empty; cannot resolve r1 from this delta; verify the fixes with a full review:`,
      ],
    },
  );
});

void test("delta recovery: missing git object on cross-base finding fails closed matching Python", () => {
  const ref = "feat-306";
  const missingSha = "a".repeat(40);
  compareCli(
    "delta-missing-obj",
    [revRow(ref, "r1", missingSha, fx.h1, FINDING), revRow(ref, "r-m1", fx.b1, fx.m1)],
    roundArgv(ref, fx.b1, fx.m1Empty, ["--delta-from", fx.m1, "--resolves", "r1"]),
    {
      rc: 1,
      contains: [
        `delta ${fx.m1}..${fx.m1Empty} is empty; cannot resolve r1 from this delta; verify the fixes with a full review:`,
      ],
    },
  );
});

void test("cross-base hasMerge: full clean review after automatic merge with fix is admitted", () => {
  const ref = "feat-401";
  compareCli(
    "full-auto-merge-ok",
    [revRow(ref, "r1", fx.b0, fx.h1, FINDING)],
    roundArgv(ref, fx.b1, fx.m1Fix, ["--resolves", "r1"]),
    { rc: 0 },
  );
});

void test("cross-base hasMerge: full clean review after chained automatic merges with fix is admitted", () => {
  const ref = "feat-402";
  compareCli(
    "full-chain-auto-merge-ok",
    [revRow(ref, "r1", fx.b0, fx.h1, FINDING)],
    roundArgv(ref, fx.b2, fx.m2Fix, ["--resolves", "r1"]),
    { rc: 0 },
  );
});

void test("cross-base hasMerge: unrelated file edit after automatic merge is rejected", () => {
  const ref = "feat-403";
  compareCli(
    "full-auto-merge-unrel",
    [revRow(ref, "r1", fx.b0, fx.h1, FINDING)],
    roundArgv(ref, fx.b1, fx.m1Unrel, ["--resolves", "r1"]),
    { rc: 1, contains: ["--resolves r1 is outside review r2's range"] },
  );
});

void test("cross-base hasMerge: reverted fix absent from target diff is rejected", () => {
  const ref = "feat-404";
  compareCli(
    "full-auto-merge-revert",
    [revRow(ref, "r1", fx.b0, fx.h1, FINDING)],
    roundArgv(ref, fx.b1, fx.m1Revert, ["--resolves", "r1"]),
    { rc: 1, contains: ["--resolves r1 is outside review r2's range"] },
  );
});

void test("cross-base hasMerge: conflict merge with fix commit is rejected", () => {
  const ref = "feat-405";
  compareCli(
    "full-conflict-merge-reject",
    [revRow(ref, "r1", fx.b0, fx.hConf1, FINDING)],
    roundArgv(ref, fx.bConf, fx.mConfFix, ["--resolves", "r1"]),
    { rc: 1, contains: ["--resolves r1 is outside review r2's range"] },
  );
});

void test("cross-base hasMerge: non-clean follow-up review after automatic merge is rejected", () => {
  const ref = "feat-406";
  compareCli(
    "full-auto-merge-nonclean",
    [revRow(ref, "r1", fx.b0, fx.h1, FINDING)],
    roundArgv(
      ref,
      fx.b1,
      fx.m1Fix,
      ["--finding-class", "follow-up=1", "--resolves", "r1"],
      "findings",
    ),
    { rc: 1, contains: ["--resolves r1 is outside review r2's range"] },
  );
});

void test("cross-base non-merge regression: pure linear rebase resolution remains admitted", () => {
  const ref = "feat-407";
  compareCli(
    "non-merge-rebased-ok",
    [revRow(ref, "r1", fx.b0, fx.h1, FINDING)],
    roundArgv(ref, fx.b1, fx.reb1, ["--resolves", "r1"]),
    { rc: 0 },
  );
});

void test("cross-base missing prior base with current merge restores commits matching Python", () => {
  const ref = "feat-408";
  const missingSha = "f".repeat(40);
  compareCli(
    "full-missing-prior-base-with-merge",
    [revRow(ref, "r1", missingSha, fx.h1, FINDING)],
    roundArgv(ref, fx.b1, fx.m1Fix, ["--resolves", "r1"]),
    { rc: 1, contains: ["restore", missingSha] },
  );
});
