// Core-RR2 Slice B: differential parity tests for mixed merge-resolution / range-diff / delta histories.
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
import { runReviewRoundCommand } from "./review-round-cli.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-rr2-mixed-")));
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

function makeSandbox(name: string) {
  const root = join(TEMP, `sb-${name}`);
  const home = join(root, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, ledger, catalog] = [
    join(cfg, "assets.yaml"),
    join(cfg, "ledger.jsonl"),
    join(cfg, "catalog.yaml"),
  ];
  writeFileSync(assets, "preferences:\n  review:\n    max_rounds: 5\n");
  writeFileSync(ledger, "");
  writeFileSync(catalog, TEST_CATALOG);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    LC_ALL: "C.UTF-8",
    HOME: home,
    CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-rr2-mixed",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { home, assets, ledger, catalog, env };
}

const implRow = (ref: string, base: string, head: string): Row => ({
  event: "implementation",
  repo: "demo",
  ref,
  ref_identity: refIdentity("demo", ref),
  role: "implementer",
  provider: "p1",
  model: "impl-a",
  effort: "high",
  family: "fam-a",
  base,
  head,
  ts: "2026-12-25T09:00:00+00:00",
});

const revRow = (ref: string, runId: string, base: string, head: string, extra: Row = {}): Row => ({
  event: "review-round",
  repo: "demo",
  ref,
  ref_identity: refIdentity("demo", ref),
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
  evidence: [`ev-${runId}`],
  ts: "2026-12-25T09:05:00+00:00",
  ...extra,
});

const seedRows = (ledger: string, rows: readonly Row[]): string => {
  const text = rows.map((r) => `${JSON.stringify(r)}\n`).join("");
  writeFileSync(ledger, text);
  return text;
};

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

function runBoth(
  label: string,
  cwd: string,
  rows: readonly Row[],
  argv: readonly string[],
  expectRc: number,
  expectOut?: string,
) {
  const [sbTs, sbPy] = [makeSandbox(`${label}-ts`), makeSandbox(`${label}-py`)];
  const initial = seedRows(sbTs.ledger, rows);
  seedRows(sbPy.ledger, rows);
  const tail = (sb: ReturnType<typeof makeSandbox>) => [
    ...argv,
    "--repo-dir",
    cwd,
    "--ledger",
    sb.ledger,
    "--catalog",
    sb.catalog,
    "--now",
    "2026-12-25T10:00:00Z",
  ];
  const ts = runReviewRoundCommand(tail(sbTs), {
    cwd,
    env: { ...sbTs.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
    home: sbTs.home,
  });
  assert.equal(ts.status, "handled", `${label}: TS deferred: ${JSON.stringify(ts)}`);
  const py = spawnSync("python3", ["-B", ORCH, "review-round", ...tail(sbPy)], {
    cwd,
    env: { ...sbPy.env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
  const norm = (s: string, sb: ReturnType<typeof makeSandbox>) =>
    s.replaceAll(sb.ledger, "<L>").replaceAll(sb.catalog, "<C>").replaceAll(sb.assets, "<A>");
  const [tsOut, pyOut] = [norm(ts.stdout, sbTs), norm(py.stdout, sbPy)];
  const [tsErr, pyErr] = [norm(ts.stderr, sbTs), norm(py.stderr, sbPy)];
  assert.equal(ts.exitCode, py.status ?? 1, `${label} rc mismatch\nTS:\n${tsOut}\nPY:\n${pyOut}`);
  assert.equal(tsOut, pyOut, `${label} stdout mismatch`);
  assert.equal(tsErr, pyErr, `${label} stderr mismatch`);
  assert.equal(ts.exitCode, expectRc, `${label} unexpected rc\n${tsOut}`);
  if (expectOut !== undefined)
    assert.ok(tsOut.includes(expectOut), `${label}: missing ${expectOut}\n${tsOut}`);
  assert.deepEqual(readRows(sbTs.ledger), readRows(sbPy.ledger), `${label} ledger mismatch`);
  if (expectRc !== 0)
    assert.equal(readFileSync(sbTs.ledger, "utf8"), initial, `${label} wrote on rejection`);
  return { rc: ts.exitCode, stdout: tsOut };
}

function buildFixtureRepo() {
  const cwd = join(TEMP, "repo");
  mkdirSync(cwd, { recursive: true });
  const tryGit = (...args: string[]) =>
    spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  const exec = (...args: string[]) => {
    const res = tryGit(...args);
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const commit = (files: Readonly<Record<string, string>>, msg: string) => {
    for (const [f, body] of Object.entries(files)) writeFileSync(join(cwd, f), body);
    exec("add", "-A");
    exec("commit", "-qm", msg);
    return exec("rev-parse", "HEAD");
  };
  const mergeConflict = (target: string, file: string, resolved: string, msg: string) => {
    assert.notEqual(tryGit("merge", "--no-ff", "-m", msg, target).status, 0);
    writeFileSync(join(cwd, file), resolved);
    exec("add", file);
    exec("commit", "--no-edit");
    return exec("rev-parse", "HEAD");
  };

  exec("init", "-q", "-b", "main", "--template=");
  const base0 = commit(
    {
      "AGENTS.md": "## Orchestration\n- Repo-name: demo\n",
      "app.ts": "export const v = 1;\n",
      "shared.ts": "export const s = 0;\n",
    },
    "init",
  );
  exec("checkout", "-qb", "feat-merge", base0);
  const h1 = commit(
    { "app.ts": "export const v = 2;\n", "shared.ts": "export const s = 1;\n" },
    "h1",
  );

  exec("checkout", "-q", "main");
  const base1 = commit({ "shared.ts": "export const s = 2;\n" }, "main-1");
  const base2 = commit({ "other.ts": "export const o = 2;\n" }, "main-2");
  const base3 = commit({ "other2.ts": "export const o2 = 1;\n" }, "main-3");

  exec("checkout", "-q", "feat-merge");
  const m1 = mergeConflict(base1, "shared.ts", "export const s = 12;\n", "m1");
  const h2Fix = commit({ "app.ts": "export const v = 3;\n" }, "h2-fix");
  exec("merge", "--no-ff", "-qm", "m2", base2);
  const m2 = exec("rev-parse", "HEAD");

  exec("checkout", "-qb", "side-branch", base1);
  const side1 = commit({ "side.ts": "export const side = 1;\n" }, "side-1");
  exec("checkout", "-qb", "non-linear", m1);
  exec("merge", "--no-ff", "-qm", "m1-nl", side1);
  const m1NonLinear = exec("rev-parse", "HEAD");

  exec("checkout", "-qb", "feat-delta", base0);
  const d1 = commit({ "app.ts": "export const v = 10;\n" }, "d1");
  const d2 = commit({ "app.ts": "export const v = 20;\n" }, "d2");
  exec("merge", "--no-ff", "-qm", "dm1", base2);
  const dm1 = exec("rev-parse", "HEAD");

  exec("checkout", "-qb", "feat-delta-empty", d1);
  exec("commit", "--allow-empty", "-qm", "d2-empty");
  const d2Empty = exec("rev-parse", "HEAD");
  exec("merge", "--no-ff", "-qm", "dm1-empty", base2);
  const dm1Empty = exec("rev-parse", "HEAD");

  exec("checkout", "-qb", "feat-reb", base2);
  const rebH1 = commit({ "app.ts": "export const v = 10;\n" }, "d1-rebased");
  exec("checkout", "-qb", "feat-reb-merge", rebH1);
  exec("merge", "--no-ff", "-qm", "reb-merge", base3);
  const rebMerge = exec("rev-parse", "HEAD");

  exec("checkout", "-q", "feat-reb");
  const rebH1Fix = commit({ "app.ts": "export const v = 11;\n" }, "d1-rebased-fix");
  exec("merge", "--no-ff", "-qm", "reb-fix-merge", base3);
  const rebFixMerge = exec("rev-parse", "HEAD");

  return {
    cwd,
    base0,
    base1,
    base2,
    base3,
    h1,
    m1,
    h2Fix,
    m2,
    m1NonLinear,
    d1,
    d2,
    dm1,
    d2Empty,
    dm1Empty,
    rebH1,
    rebMerge,
    rebH1Fix,
    rebFixMerge,
  };
}

const fx = buildFixtureRepo();
const finding = { result: "findings", finding_classes: { security: 1 } };
const roundArgs = (
  ref: string,
  id: string,
  base: string,
  head: string,
  extra: readonly string[] = [],
) => [
  "--ref",
  ref,
  "--run-id",
  id,
  "--result",
  "clean",
  "--base",
  base,
  "--head",
  head,
  "--implementer",
  "impl-a",
  "--reviewer",
  "p2:rev-b@high",
  "--evidence",
  `ev-${id}`,
  ...extra,
];

void test("Path 1: non-range-diff --resolves with valid earlier merge-resolution (full and delta)", () => {
  const ref = "feat-301";
  const rows = [
    implRow(ref, fx.base0, fx.h1),
    implRow(ref, fx.base1, fx.m1),
    revRow(ref, "r1", fx.base0, fx.h1, finding),
    revRow(ref, "r2", fx.base1, fx.m1, {
      scope: "merge-resolution",
      old_base: fx.base0,
      old_head: fx.h1,
    }),
  ];
  runBoth(
    "p1-full-ok",
    fx.cwd,
    rows,
    roundArgs(ref, "r3", fx.base1, fx.h2Fix, ["--resolves", "r1"]),
    0,
  );
  runBoth(
    "p1-delta-ok",
    fx.cwd,
    rows,
    roundArgs(ref, "r3", fx.base1, fx.h2Fix, ["--delta-from", fx.m1, "--resolves", "r1"]),
    0,
  );
  runBoth(
    "p1-delta-nonlinear",
    fx.cwd,
    rows,
    roundArgs(ref, "r3", fx.base1, fx.m1NonLinear, ["--delta-from", fx.m1, "--resolves", "r1"]),
    1,
    "linear delta from its reviewed predecessor",
  );
});

void test("Path 1: non-range-diff --resolves with invalid earlier merge-resolution rejects with zero writes", () => {
  const ref = "feat-302";
  // Missing implementation receipt for base1..m1 makes r2 unverified.
  const rows = [
    implRow(ref, fx.base0, fx.h1),
    revRow(ref, "r1", fx.base0, fx.h1, finding),
    revRow(ref, "r2", fx.base1, fx.m1, {
      scope: "merge-resolution",
      old_base: fx.base0,
      old_head: fx.h1,
    }),
  ];
  runBoth(
    "p1-invalid-full",
    fx.cwd,
    rows,
    roundArgs(ref, "r3", fx.base1, fx.h2Fix, ["--resolves", "r1"]),
    1,
    "--resolves r1 is outside review r3's range",
  );
  runBoth(
    "p1-invalid-delta",
    fx.cwd,
    rows,
    roundArgs(ref, "r3", fx.base1, fx.h2Fix, ["--delta-from", fx.m1, "--resolves", "r1"]),
    1,
    "repair the range-diff evidence used by this delta",
  );
});

void test("Path 1 ordering: m < n excludes later merge-resolution rows from resolutionHistory", () => {
  const ref = "feat-303";
  // r3 is a valid merge-resolution recorded AFTER r2; amending r2 must not see r3.
  const laterRows = [
    implRow(ref, fx.base0, fx.h1),
    implRow(ref, fx.base1, fx.m1),
    revRow(ref, "r1", fx.base0, fx.h1, finding),
    revRow(ref, "r2", fx.base1, fx.h2Fix),
    revRow(ref, "r3", fx.base1, fx.m1, {
      scope: "merge-resolution",
      old_base: fx.base0,
      old_head: fx.h1,
    }),
  ];
  runBoth(
    "p1-order-later-excluded",
    fx.cwd,
    laterRows,
    roundArgs(ref, "r2", fx.base1, fx.h2Fix, ["--resolves", "r1"]),
    1,
    "--resolves r1 is outside review r2's range",
  );

  // r2 (m=2 < n=3) is valid; r4 (m=4 > n=3) is later and excluded; amending r3 succeeds via r2.
  const mixedOrderRows = [
    implRow(ref, fx.base0, fx.h1),
    implRow(ref, fx.base1, fx.m1),
    implRow(ref, fx.base2, fx.m2),
    revRow(ref, "r1", fx.base0, fx.h1, finding),
    revRow(ref, "r2", fx.base1, fx.m1, {
      scope: "merge-resolution",
      old_base: fx.base0,
      old_head: fx.h1,
    }),
    revRow(ref, "r3", fx.base1, fx.h2Fix),
    revRow(ref, "r4", fx.base2, fx.m2, {
      scope: "merge-resolution",
      old_base: fx.base1,
      old_head: fx.h2Fix,
    }),
  ];
  runBoth(
    "p1-order-earlier-included",
    fx.cwd,
    mixedOrderRows,
    roundArgs(ref, "r3", fx.base1, fx.h2Fix, ["--resolves", "r1"]),
    0,
  );
});

void test("Path 2: merge-resolution turn with earlier delta_from rows (valid, unresolved, empty)", () => {
  const ref = "feat-304";
  const baseRows = [
    implRow(ref, fx.base0, fx.d2),
    implRow(ref, fx.base2, fx.dm1),
    revRow(ref, "r1", fx.base0, fx.d1, finding),
  ];
  runBoth(
    "p2-delta-resolved-ok",
    fx.cwd,
    [...baseRows, revRow(ref, "r2", fx.base0, fx.d2, { delta_from: fx.d1, resolves: ["r1"] })],
    roundArgs(ref, "r3", fx.base2, fx.dm1, ["--merge-from", `${fx.base0}..${fx.d2}`]),
    0,
  );
  runBoth(
    "p2-delta-unresolved",
    fx.cwd,
    [...baseRows, revRow(ref, "r2", fx.base0, fx.d2, { delta_from: fx.d1 })],
    roundArgs(ref, "r3", fx.base2, fx.dm1, ["--merge-from", `${fx.base0}..${fx.d2}`]),
    1,
    "r1",
  );
  const emptyRows = [
    implRow(ref, fx.base0, fx.d2Empty),
    implRow(ref, fx.base2, fx.dm1Empty),
    revRow(ref, "r1", fx.base0, fx.d1, finding),
    revRow(ref, "r2", fx.base0, fx.d2Empty, { delta_from: fx.d1, resolves: ["r1"] }),
  ];
  runBoth(
    "p2-delta-empty-rejected",
    fx.cwd,
    emptyRows,
    roundArgs(ref, "r3", fx.base2, fx.dm1Empty, ["--merge-from", `${fx.base0}..${fx.d2Empty}`]),
    1,
    "empty",
  );
});

void test("Path 2: merge-resolution turn with earlier range-diff and range-diff+delta rows", () => {
  const ref = "feat-305";
  const validRd = [
    implRow(ref, fx.base0, fx.d1),
    implRow(ref, fx.base2, fx.rebH1),
    implRow(ref, fx.base3, fx.rebMerge),
    revRow(ref, "r1", fx.base0, fx.d1),
    revRow(ref, "r2", fx.base2, fx.rebH1, {
      scope: "range-diff",
      old_base: fx.base0,
      old_head: fx.d1,
    }),
  ];
  runBoth(
    "p2-rd-valid",
    fx.cwd,
    validRd,
    roundArgs(ref, "r3", fx.base3, fx.rebMerge, ["--merge-from", `${fx.base2}..${fx.rebH1}`]),
    0,
  );

  // Missing implRow for base0..d1 invalidates r2; merge-from must reject r3.
  const invalidRd = validRd.filter((r) => !(r.event === "implementation" && r.head === fx.d1));
  runBoth(
    "p2-rd-invalid",
    fx.cwd,
    invalidRd,
    roundArgs(ref, "r3", fx.base3, fx.rebMerge, ["--merge-from", `${fx.base2}..${fx.rebH1}`]),
    1,
    "before using --merge-from",
  );

  // Earlier range-diff + delta_from followed by merge-resolution.
  const rdDelta = [
    implRow(ref, fx.base0, fx.d1),
    implRow(ref, fx.base2, fx.rebH1Fix),
    implRow(ref, fx.base3, fx.rebFixMerge),
    revRow(ref, "r1", fx.base0, fx.d1),
    revRow(ref, "r2", fx.base2, fx.rebH1Fix, {
      scope: "range-diff",
      old_base: fx.base0,
      old_head: fx.d1,
      delta_from: fx.rebH1,
    }),
  ];
  runBoth(
    "p2-rd-delta-valid",
    fx.cwd,
    rdDelta,
    roundArgs(ref, "r3", fx.base3, fx.rebFixMerge, ["--merge-from", `${fx.base2}..${fx.rebH1Fix}`]),
    0,
  );

  // Earlier merge-resolution + delta_from followed by another merge-resolution.
  const mrDelta = [
    implRow(ref, fx.base0, fx.h1),
    implRow(ref, fx.base1, fx.m1),
    implRow(ref, fx.base1, fx.h2Fix),
    implRow(ref, fx.base2, fx.m2),
    revRow(ref, "r1", fx.base0, fx.h1),
    revRow(ref, "r2", fx.base1, fx.m1, {
      scope: "merge-resolution",
      old_base: fx.base0,
      old_head: fx.h1,
    }),
    revRow(ref, "r3", fx.base1, fx.h2Fix, { delta_from: fx.m1 }),
  ];
  runBoth(
    "p2-mr-delta-valid",
    fx.cwd,
    mrDelta,
    roundArgs(ref, "r4", fx.base2, fx.m2, ["--merge-from", `${fx.base1}..${fx.h2Fix}`]),
    0,
  );
});
