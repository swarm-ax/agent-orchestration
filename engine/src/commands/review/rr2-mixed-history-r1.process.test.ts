// Core-RR2 Slice B R1 regression tests (F1-F4): differential parity against AO_ENGINE=python.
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
const CLI = join(ROOT, "engine/src/cli.ts");
const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-rr2-r1-")));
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
  writeFileSync(assets, "preferences:\n  review:\n    max_rounds: 6\n");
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
    AO_HOST_ID: "host-rr2-r1",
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
  opts?: { expectOut?: string; expectDefer?: string },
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
  let tsRc: number;
  let tsStdout: string;
  let tsStderr: string;
  if (opts?.expectDefer !== undefined) {
    assert.equal(ts.status, "defer", `${label}: expected defer, got ${JSON.stringify(ts)}`);
    assert.ok(
      ts.reason.includes(opts.expectDefer),
      `${label}: unexpected defer reason: ${ts.reason}`,
    );
    assert.equal(readFileSync(sbTs.ledger, "utf8"), initial, `${label}: wrote on defer`);
    const cli = spawnSync(process.execPath, [CLI, "review-round", ...tail(sbTs)], {
      cwd,
      env: { ...sbTs.env, AO_ENGINE: "ts" },
      encoding: "utf8",
    });
    tsRc = cli.status ?? 1;
    tsStdout = cli.stdout;
    tsStderr = cli.stderr;
  } else {
    assert.equal(ts.status, "handled", `${label}: TS deferred: ${JSON.stringify(ts)}`);
    tsRc = ts.exitCode;
    tsStdout = ts.stdout;
    tsStderr = ts.stderr;
  }
  const py = spawnSync("python3", ["-B", ORCH, "review-round", ...tail(sbPy)], {
    cwd,
    env: { ...sbPy.env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
  const norm = (s: string, sb: ReturnType<typeof makeSandbox>) =>
    s.replaceAll(sb.ledger, "<L>").replaceAll(sb.catalog, "<C>").replaceAll(sb.assets, "<A>");
  const [tsOut, pyOut] = [norm(tsStdout, sbTs), norm(py.stdout, sbPy)];
  const [tsErr, pyErr] = [norm(tsStderr, sbTs), norm(py.stderr, sbPy)];
  assert.equal(tsRc, py.status ?? 1, `${label} rc mismatch\nTS:\n${tsOut}\nPY:\n${pyOut}`);
  assert.equal(tsOut, pyOut, `${label} stdout mismatch`);
  assert.equal(tsErr, pyErr, `${label} stderr mismatch`);
  assert.equal(tsRc, expectRc, `${label} unexpected rc\n${tsOut}`);
  if (opts?.expectOut !== undefined)
    assert.ok(tsOut.includes(opts.expectOut), `${label}: missing ${opts.expectOut}\n${tsOut}`);
  assert.deepEqual(readRows(sbTs.ledger), readRows(sbPy.ledger), `${label} ledger mismatch`);
  if (expectRc !== 0)
    assert.equal(readFileSync(sbTs.ledger, "utf8"), initial, `${label} wrote on rejection`);
}

function buildFixtureRepo() {
  const cwd = join(TEMP, "repo");
  mkdirSync(cwd, { recursive: true });
  const exec = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const commit = (files: Readonly<Record<string, string>>, msg: string) => {
    for (const [f, body] of Object.entries(files)) writeFileSync(join(cwd, f), body);
    exec("add", "-A");
    exec("commit", "-qm", msg);
    return exec("rev-parse", "HEAD");
  };

  exec("init", "-q", "-b", "main", "--template=");
  const base0 = commit(
    { "AGENTS.md": "## Orchestration\n- Repo-name: demo\n", "app.ts": "export const v = 0;\n" },
    "init",
  );
  exec("checkout", "-q", "main");
  const base1 = commit({ "other.ts": "export const o = 1;\n" }, "main-1");

  // Linear chain c1 -> c2 -> c3 off base0, merged with base1 -> m1.
  exec("checkout", "-qb", "feat-chain", base0);
  const c1 = commit({ "app.ts": "export const v = 1;\n" }, "c1");
  const c2 = commit({ "app.ts": "export const v = 2;\n" }, "c2");
  const c3 = commit({ "app.ts": "export const v = 3;\n" }, "c3");
  exec("merge", "--no-ff", "-qm", "m1", base1);
  const m1 = exec("rev-parse", "HEAD");

  // Equivalent patch to base0..c3 on a separate branch (same tree, same base0).
  exec("checkout", "-qb", "feat-equiv", base0);
  const c3Equiv = commit({ "app.ts": "export const v = 3;\n" }, "c3-squashed");

  // F2 graph: u1 off base0 -> merged into base1 as mU1 -> p1 -> p2 -> p3.
  exec("checkout", "-qb", "feat-f2", base0);
  const u1 = commit({ "app.ts": "export const v = 10;\n" }, "u1");
  exec("merge", "--no-ff", "-qm", "m-u1", base1);
  const mU1 = exec("rev-parse", "HEAD");
  const p1 = commit({ "app.ts": "export const v = 20;\n" }, "p1");
  const p2 = commit({ "app.ts": "export const v = 30;\n" }, "p2");
  const p3 = commit({ "app.ts": "export const v = 40;\n" }, "p3");

  return { cwd, base0, base1, c1, c2, c3, m1, c3Equiv, u1, mU1, p1, p2, p3 };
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

void test("F1: concurrent finding recorded after delta on intermediate commit blocks --merge-from", () => {
  const ref = "feat-r1-f1";
  const rows = [
    implRow(ref, fx.base0, fx.c3),
    implRow(ref, fx.base1, fx.m1),
    revRow(ref, "r1", fx.base0, fx.c1),
    revRow(ref, "r2", fx.base0, fx.c3, { delta_from: fx.c1 }),
    // Recorded AFTER r2 on intermediate commit c2 between c1 and c3.
    revRow(ref, "r3", fx.base0, fx.c2, finding),
  ];
  runBoth(
    "f1-concurrent-intermediate",
    fx.cwd,
    rows,
    roundArgs(ref, "r4", fx.base1, fx.m1, ["--merge-from", `${fx.base0}..${fx.c3}`]),
    1,
    { expectOut: "r3" },
  );
});

void test("F2: delta coverage does not traverse edges of intermediate finding ranges", () => {
  const ref = "feat-r1-f2";
  const rows = [
    implRow(ref, fx.base0, fx.u1),
    implRow(ref, fx.base1, fx.mU1),
    revRow(ref, "r1", fx.base0, fx.u1, finding),
    revRow(ref, "r2", fx.base1, fx.mU1, {
      scope: "merge-resolution",
      old_base: fx.base0,
      old_head: fx.u1,
    }),
    // Full review on base1..p1 (no delta_from edge back to mU1).
    revRow(ref, "r3", fx.base1, fx.p1),
    // Intermediate finding on base1..p2 plus a delta row from mU1 -> p2.
    revRow(ref, "r4", fx.base1, fx.p2, finding),
    revRow(ref, "r5", fx.base1, fx.p2, { delta_from: fx.mU1 }),
  ];
  // Delta p1..p3 must NOT follow r5's edge (p2 -> mU1 -> base0..u1) to resolve unrelated r1.
  runBoth(
    "f2-intermediate-edge-no-leak",
    fx.cwd,
    rows,
    roundArgs(ref, "r6", fx.base1, fx.p3, ["--delta-from", fx.p1, "--resolves", "r1"]),
    1,
    { expectOut: "--resolves r1 is outside review r6's range" },
  );
});

void test("F3: malformed evidence on exact or equivalent-patch row rejects --merge-from even with valid delta", () => {
  const refExact = "feat-r1-f3a";
  const exactMalformed = [
    implRow(refExact, fx.base0, fx.c3),
    implRow(refExact, fx.base1, fx.m1),
    revRow(refExact, "r1", fx.base0, fx.c1),
    revRow(refExact, "r2", fx.base0, fx.c3, { delta_from: fx.c1 }),
    revRow(refExact, "r-bad", fx.base0, fx.c3, { candidate_manifest_sha256: "bad" }),
  ];
  runBoth(
    "f3-exact-malformed",
    fx.cwd,
    exactMalformed,
    roundArgs(refExact, "r3", fx.base1, fx.m1, ["--merge-from", `${fx.base0}..${fx.c3}`]),
    1,
    { expectOut: "repair the malformed review evidence on the previously reviewed range" },
  );

  const refEquiv = "feat-r1-f3b";
  const equivMalformed = [
    implRow(refEquiv, fx.base0, fx.c3),
    implRow(refEquiv, fx.base1, fx.m1),
    revRow(refEquiv, "r1", fx.base0, fx.c1),
    revRow(refEquiv, "r2", fx.base0, fx.c3, { delta_from: fx.c1 }),
    revRow(refEquiv, "r-eq-bad", fx.base0, fx.c3Equiv, {
      ...finding,
      candidate_manifest_sha256: "bad",
    }),
  ];
  runBoth(
    "f3-equiv-malformed",
    fx.cwd,
    equivMalformed,
    roundArgs(refEquiv, "r3", fx.base1, fx.m1, ["--merge-from", `${fx.base0}..${fx.c3}`]),
    1,
    { expectOut: "repair the malformed review evidence on the previously reviewed range" },
  );
});

void test("F4: two pending deltas without eligible rows defer cleanly with zero writes and match Python", () => {
  const ref = "feat-r1-f4";
  const rows = [
    implRow(ref, fx.base0, fx.c3),
    implRow(ref, fx.base1, fx.m1),
    revRow(ref, "r1", fx.base0, fx.c1, finding),
    revRow(ref, "r2", fx.base0, fx.c3, { delta_from: fx.c1 }),
    revRow(ref, "r3", fx.base0, fx.c3, { delta_from: fx.c1 }),
  ];
  runBoth(
    "f4-two-pending-deltas",
    fx.cwd,
    rows,
    roundArgs(ref, "r4", fx.base1, fx.m1, ["--merge-from", `${fx.base0}..${fx.c3}`]),
    1,
    { expectDefer: "multi-row pending delta merge source needs Python" },
  );
});
