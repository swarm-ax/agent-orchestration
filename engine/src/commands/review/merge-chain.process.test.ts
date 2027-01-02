// Differential parity tests for --merge-from & chained automatic merges:
// compares TS native (AO_ALLOW_PYTHON=0) against Python oracle (AO_ENGINE=python / orch.py).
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

import type { Row } from "./projection.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-merge-chain-diff-")));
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

const COMMON = [
  "--implementer",
  "claude-opus-5-5",
  "--reviewer",
  "openai:gpt-6-3-astra@high",
  "--now",
  "2026-12-25T10:00:00Z",
];

function makeSandbox(name: string) {
  const home = join(TEMP, `sb-${name}`, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, ledger] = [join(cfg, "assets.yaml"), join(cfg, "ledger.jsonl")];
  writeFileSync(assets, "preferences:\n  review:\n    max_rounds: 3\n");
  writeFileSync(ledger, "");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    LC_ALL: "C.UTF-8",
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-diff-mc",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { home, assets, ledger, env };
}

const implReceipt = (ref: string, base: string, head: string): Row => ({
  event: "implementation",
  repo: "demo",
  ref,
  ref_identity: { version: 1, kind: "local", namespace: "demo", local_id: ref },
  role: "implementer",
  provider: "anthropic",
  model: "claude-opus-5-5",
  effort: "high",
  family: "anthropic",
  base,
  head,
  ts: "2026-12-25T09:00:00+00:00",
});

const appendRow = (ledger: string, row: Row): void => {
  const prev = existsSync(ledger) ? readFileSync(ledger, "utf8") : "";
  writeFileSync(ledger, `${prev}${JSON.stringify(row)}\n`);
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
  argv: readonly string[],
  sbTs: ReturnType<typeof makeSandbox>,
  sbPy: ReturnType<typeof makeSandbox>,
) {
  const ts = runReviewRoundCommand([...argv, "--repo-dir", cwd, "--ledger", sbTs.ledger], {
    cwd,
    env: { ...sbTs.env, AO_ALLOW_PYTHON: "0" },
    home: sbTs.home,
  });
  assert.equal(ts.status, "handled", `${label}: TS deferred: ${JSON.stringify(ts)}`);
  const py = spawnSync(
    "python3",
    ["-B", ORCH, "review-round", ...argv, "--repo-dir", cwd, "--ledger", sbPy.ledger],
    { cwd, env: { ...sbPy.env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" }, encoding: "utf8" },
  );
  const tsNorm = ts.stdout.replaceAll(sbTs.ledger, "<L>");
  const pyNorm = py.stdout.replaceAll(sbPy.ledger, "<L>");
  assert.equal(ts.exitCode, py.status ?? 1, `${label} rc mismatch\nTS:\n${tsNorm}\nPY:\n${pyNorm}`);
  assert.equal(tsNorm, pyNorm, `${label} stdout mismatch`);
  assert.deepEqual(readRows(sbTs.ledger), readRows(sbPy.ledger), `${label} ledger mismatch`);
  return { rc: ts.exitCode, stdout: tsNorm };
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
      "base.txt": "v0\n",
      "shared.txt": "s0\n",
      ".gitattributes": "union.txt merge=union\n",
      "union.txt": "u0\n",
    },
    "init",
  );
  exec("checkout", "-qb", "s1-feat", base0);
  const s1OldHead = commit({ "s1.txt": "f1\n" }, "s1-feat");
  exec("checkout", "-q", "main");
  const base1 = commit({ "base.txt": "v1\n" }, "main-1");
  exec("checkout", "-q", "s1-feat");
  exec("merge", "--no-ff", "-qm", "s1-merge", base1);
  const s1Merge = exec("rev-parse", "HEAD");

  exec("checkout", "-qb", "s2-feat", base0);
  const s2OldHead = commit({ "s2.txt": "f2\n" }, "s2-old");
  const s2Leading = commit({ "shared.txt": "s2-lead\n" }, "s2-lead");
  exec("checkout", "-q", "main");
  const base2 = commit({ "shared.txt": "main-2\n" }, "main-2");
  exec("checkout", "-q", "s2-feat");
  exec("merge", "--no-ff", "-qm", "s2-mid", base1);
  const s2Final = mergeConflict(base2, "shared.txt", "s2-resolved\n", "s2-final");

  exec("checkout", "-qb", "s3-feat", base0);
  const s3OldHead = commit({ "shared.txt": "s3-feat\n" }, "s3-feat");
  exec("checkout", "-q", "main");
  const base3 = commit({ "base.txt": "v3\n" }, "main-3");
  exec("checkout", "-q", "s3-feat");
  const s3Mid = mergeConflict(base2, "shared.txt", "s3-mid-resolved\n", "s3-mid");
  exec("merge", "--no-ff", "-qm", "s3-final", base3);
  const s3Final = exec("rev-parse", "HEAD");

  exec("checkout", "-qb", "s4-feat", s1Merge);
  const s4Trailing = commit({ "s4-tail.txt": "tail\n" }, "s4-tail");

  exec("checkout", "-qb", "s5-feat", base0);
  const s5OldHead = commit({ "union.txt": "u-feat\n" }, "s5-feat");
  exec("checkout", "-q", "main");
  const base4 = commit({ "union.txt": "u-main\n" }, "main-union");
  exec("checkout", "-q", "s5-feat");
  exec("merge", "--no-ff", "-qm", "s5-union", base4);
  const s5UnionMerge = exec("rev-parse", "HEAD");

  return {
    cwd,
    base0,
    base1,
    base2,
    base3,
    base4,
    s1OldHead,
    s1Merge,
    s2OldHead,
    s2Leading,
    s2Final,
    s3OldHead,
    s3Mid,
    s3Final,
    s4Trailing,
    s5OldHead,
    s5UnionMerge,
  };
}

const fx = buildFixtureRepo();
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
  "--evidence",
  `ev-${id}`,
  ...COMMON,
  ...extra,
];

void test("differential parity: single clean base-merge records merge-resolution identically", () => {
  const [sbTs, sbPy] = [makeSandbox("s1-ts"), makeSandbox("s1-py")];
  for (const sb of [sbTs, sbPy]) {
    appendRow(sb.ledger, implReceipt("merge-s1", fx.base0, fx.s1OldHead));
    appendRow(sb.ledger, implReceipt("merge-s1", fx.base1, fx.s1Merge));
  }
  assert.equal(
    runBoth("s1-r1", fx.cwd, roundArgs("merge-s1", "r1", fx.base0, fx.s1OldHead), sbTs, sbPy).rc,
    0,
  );
  const r2 = runBoth(
    "s1-r2",
    fx.cwd,
    roundArgs("merge-s1", "r2", fx.base1, fx.s1Merge, [
      "--merge-from",
      `${fx.base0}..${fx.s1OldHead}`,
    ]),
    sbTs,
    sbPy,
  );
  assert.equal(r2.rc, 0);
});

void test("differential parity: chained automatic merge rewrites old_head to leading commit", () => {
  const [sbTs, sbPy] = [makeSandbox("s2-ts"), makeSandbox("s2-py")];
  for (const sb of [sbTs, sbPy]) {
    appendRow(sb.ledger, implReceipt("merge-s2", fx.base0, fx.s2Leading));
    appendRow(sb.ledger, implReceipt("merge-s2", fx.base2, fx.s2Final));
  }
  assert.equal(
    runBoth("s2-r1", fx.cwd, roundArgs("merge-s2", "r1", fx.base0, fx.s2Leading), sbTs, sbPy).rc,
    0,
  );
  const r2 = runBoth(
    "s2-r2",
    fx.cwd,
    roundArgs("merge-s2", "r2", fx.base2, fx.s2Final, [
      "--merge-from",
      `${fx.base0}..${fx.s2OldHead}`,
    ]),
    sbTs,
    sbPy,
  );
  assert.equal(r2.rc, 0);
});

void test("differential parity: unreviewed non-automatic intermediate merge rejects identically", () => {
  const [sbTs, sbPy] = [makeSandbox("s3-ts"), makeSandbox("s3-py")];
  for (const sb of [sbTs, sbPy]) {
    appendRow(sb.ledger, implReceipt("merge-s3", fx.base0, fx.s3OldHead));
    appendRow(sb.ledger, implReceipt("merge-s3", fx.base3, fx.s3Final));
  }
  runBoth("s3-r1", fx.cwd, roundArgs("merge-s3", "r1", fx.base0, fx.s3OldHead), sbTs, sbPy);
  const r2 = runBoth(
    "s3-r2",
    fx.cwd,
    roundArgs("merge-s3", "r2", fx.base3, fx.s3Final, [
      "--merge-from",
      `${fx.base0}..${fx.s3OldHead}`,
    ]),
    sbTs,
    sbPy,
  );
  assert.equal(r2.rc, 1);
  assert.ok(
    r2.stdout.includes(`review merge resolution ${fx.s3Mid} before recording ${fx.s3Final}`),
    r2.stdout,
  );
});

void test("differential parity: trailing commit after merge rejects identically", () => {
  const [sbTs, sbPy] = [makeSandbox("s4-ts"), makeSandbox("s4-py")];
  for (const sb of [sbTs, sbPy]) {
    appendRow(sb.ledger, implReceipt("merge-s4", fx.base0, fx.s1OldHead));
    appendRow(sb.ledger, implReceipt("merge-s4", fx.base1, fx.s4Trailing));
  }
  const r2 = runBoth(
    "s4-r2",
    fx.cwd,
    roundArgs("merge-s4", "r2", fx.base1, fx.s4Trailing, [
      "--merge-from",
      `${fx.base0}..${fx.s1OldHead}`,
    ]),
    sbTs,
    sbPy,
  );
  assert.equal(r2.rc, 1);
  assert.ok(r2.stdout.includes("review the merge and subsequent commits"), r2.stdout);
});

void test("differential parity: .gitattributes merge=union conflict rejects identically", () => {
  const [sbTs, sbPy] = [makeSandbox("s5-ts"), makeSandbox("s5-py")];
  for (const sb of [sbTs, sbPy]) {
    appendRow(sb.ledger, implReceipt("merge-s5", fx.base0, fx.s5OldHead));
    appendRow(sb.ledger, implReceipt("merge-s5", fx.base4, fx.s5UnionMerge));
  }
  runBoth("s5-r1", fx.cwd, roundArgs("merge-s5", "r1", fx.base0, fx.s5OldHead), sbTs, sbPy);
  const r2 = runBoth(
    "s5-r2",
    fx.cwd,
    roundArgs("merge-s5", "r2", fx.base4, fx.s5UnionMerge, [
      "--merge-from",
      `${fx.base0}..${fx.s5OldHead}`,
    ]),
    sbTs,
    sbPy,
  );
  assert.equal(r2.rc, 1);
  assert.ok(r2.stdout.includes("merge-tree found conflicts between"), r2.stdout);
});
