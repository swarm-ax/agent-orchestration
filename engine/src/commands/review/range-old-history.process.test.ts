// R3 F9 + F10: dirty latest exact review and text_only_paths historical range-diff parity tests.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { refIdentity } from "../ledger/attempt.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import { nodeRoundCapPorts, runReviewRound, type Row } from "./entry.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-r3-old-hist-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
  AO_HOST_ID: "host-r3",
  AO_LEDGER_INDEX: "0",
  AO_NO_DAEMON: "1",
  PYTHONDONTWRITEBYTECODE: "1",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const TEST_CATALOG =
  "models:\n  - id: impl-a\n    family: fam-a\n  - id: rev-b\n    family: fam-b\n";

const seed = (rows: readonly Row[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const readRows = (path: string): Row[] =>
  !existsSync(path)
    ? []
    : readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
          const { idempotency_key: _k, ref_shadow: _s, ...rest } = JSON.parse(line) as Row;
          return rest;
        });

function makeRepo(name: string, reviewOptions?: string) {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const commit = (file: string, content: string, msg: string) => {
    writeFileSync(join(cwd, file), content);
    git("add", file);
    git("commit", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  git("init", "-b", "main");
  const extra = reviewOptions === undefined ? "" : `- Review-options: ${reviewOptions}\n`;
  writeFileSync(join(cwd, "AGENTS.md"), `## Orchestration\n- Repo-name: demo\n${extra}`);
  writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
  writeFileSync(join(cwd, "other.ts"), "export const o = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const head1 = commit("app.ts", "export const v = 2;\n", "c1");
  const head2 = commit("notes.md", "# docs only\n", "notes");
  git("checkout", "-b", "main-move", base);
  const newBase = commit("other.ts", "export const o = 2;\n", "main-advance");
  const rebased1 = commit("app.ts", "export const v = 2;\n", "c1-rebased");
  const rebased2 = commit("notes.md", "# docs only\n", "notes-rebased");
  return { cwd, base, head1, head2, newBase, rebased1, rebased2, git };
}

function makeSandbox(name: string, seedText: string) {
  const home = join(TEMP, `sb-${name}`, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, ledger, catalog] = [
    join(cfg, "assets.yaml"),
    join(cfg, "ledger.jsonl"),
    join(cfg, "catalog.yaml"),
  ];
  writeFileSync(assets, "providers: []\npreferences:\n  review:\n    max_rounds: 10\n");
  writeFileSync(catalog, TEST_CATALOG);
  writeFileSync(ledger, seedText);
  return {
    home,
    cfg,
    assets,
    ledger,
    catalog,
    env: { ...BASE_ENV, HOME: home, AO_ASSETS: assets },
  };
}

const implRow = (ref: string, base: string, head: string): Row => ({
  event: "implementation",
  repo: "demo",
  ref,
  run_id: "impl-1",
  role: "implementer",
  provider: "p1",
  model: "impl-a",
  effort: "high",
  family: "fam-a",
  base,
  head,
  dirty: false,
  ts: "2026-12-25T09:00:00+00:00",
  ref_identity: refIdentity("demo", ref),
});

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

function verifyDeferredParity(opts: {
  label: string;
  cwd: string;
  seedText: string;
  seedCount: number;
  argv: readonly string[];
  deferSubstr: string;
  expectRc: number;
  expectOutSubstr: string;
}) {
  const [sbNoPy, sbCli, sbPy] = [
    makeSandbox(`${opts.label}-nopy`, opts.seedText),
    makeSandbox(`${opts.label}-cli`, opts.seedText),
    makeSandbox(`${opts.label}-py`, opts.seedText),
  ];
  const tail = (sb: ReturnType<typeof makeSandbox>) => [
    ...opts.argv,
    "--repo-dir",
    opts.cwd,
    "--ledger",
    sb.ledger,
    "--catalog",
    sb.catalog,
    "--now",
    "2026-12-25T10:00:00Z",
  ];
  const parsed = parseReviewRound(["review-round", ...tail(sbNoPy)], {
    cwd: opts.cwd,
    home: sbNoPy.home,
  });
  assert.equal(parsed.status, "ok");
  const beforeFiles = readdirSync(sbNoPy.home, { recursive: true, encoding: "utf8" }).sort();
  assert.throws(
    () =>
      runReviewRound(
        parsed.namespace,
        nodeRoundCapPorts(parsed.namespace, {
          env: { ...sbNoPy.env, AO_ALLOW_PYTHON: "0" },
          cwd: opts.cwd,
          print: () => {},
        }),
      ),
    (err: unknown) => err instanceof Error && err.message.includes(opts.deferSubstr),
    `${opts.label}: expected pre-lock Defer containing "${opts.deferSubstr}"`,
  );
  assert.equal(readRows(sbNoPy.ledger).length, opts.seedCount, `${opts.label}: 0 rows written`);
  assert.deepEqual(
    readdirSync(sbNoPy.home, { recursive: true, encoding: "utf8" }).sort(),
    beforeFiles,
    `${opts.label}: 0 lock/extra files`,
  );

  assert.equal(readFileSync(sbNoPy.ledger, "utf8"), opts.seedText);
  const cli = spawnSync(
    process.execPath,
    [join(ROOT, "engine/src/cli.ts"), "review-round", ...tail(sbCli)],
    { cwd: opts.cwd, env: { ...sbCli.env, AO_ENGINE: "ts" }, encoding: "utf8" },
  );
  const py = spawnSync("python3", ["-B", ORCH, "review-round", ...tail(sbPy)], {
    cwd: opts.cwd,
    env: { ...sbPy.env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  const norm = (text: string, sb: ReturnType<typeof makeSandbox>) =>
    text.replaceAll(sb.ledger, "<L>").replaceAll(sb.catalog, "<C>").replaceAll(sb.assets, "<A>");
  assert.equal(cli.status, opts.expectRc, `${opts.label} cli: ${cli.stdout}${cli.stderr}`);
  assert.equal(cli.status, py.status, `${opts.label}: rc mismatch`);
  assert.equal(norm(cli.stdout, sbCli), norm(py.stdout, sbPy), `${opts.label}: stdout mismatch`);
  assert.ok(cli.stdout.includes(opts.expectOutSubstr), cli.stdout);
  assert.deepEqual(readRows(sbCli.ledger), readRows(sbPy.ledger), `${opts.label}: ledger mismatch`);
}

const rebaseArgs = (ref: string, base: string, head: string, old: string) => [
  "--ref",
  ref,
  "--run-id",
  "rx",
  "--result",
  "clean",
  "--base",
  base,
  "--head",
  head,
  "--rebase-from",
  old,
  "--implementer",
  "impl-a",
  "--reviewer",
  "p2:rev-b@high",
  "--evidence",
  "evx",
];

void test("F9: latest exact review with dirty=true blocks --rebase-from (pre-lock defer + Python parity)", () => {
  const r = makeRepo("f9-dirty");
  const ref = "feat-f9";
  const rows = [
    implRow(ref, r.base, r.head1),
    revRow(ref, "r1", r.base, r.head1),
    revRow(ref, "r2", r.base, r.head1, { dirty: true, ts: "2026-12-25T09:06:00+00:00" }),
    implRow(ref, r.newBase, r.rebased1),
  ];
  verifyDeferredParity({
    label: "f9-dirty-exact",
    cwd: r.cwd,
    seedText: seed(rows),
    seedCount: rows.length,
    argv: rebaseArgs(ref, r.newBase, r.rebased1, `${r.base}..${r.head1}`),
    deferSubstr: "complex historical rebase-from",
    expectRc: 1,
    expectOutSubstr: "current evidence is from a dirty tree",
  });
});

void test("F10: text_only_paths historical --rebase-from defers pre-lock and matches Python (reject + accept)", () => {
  const r = makeRepo("f10-text-only", '{"text_only_paths":["notes.md"]}');
  const ref = "feat-f10";
  const finding = { result: "findings", finding_classes: { security: 1 } };

  // Case 1: finding on b..h1, notes.md-only commit b..h2 reviewed clean without --resolves -> Python rejects
  const rejRows = [
    implRow(ref, r.base, r.head2),
    revRow(ref, "r1", r.base, r.head1, finding),
    revRow(ref, "r2", r.base, r.head2, { ts: "2026-12-25T09:06:00+00:00" }),
    implRow(ref, r.newBase, r.rebased2),
  ];
  verifyDeferredParity({
    label: "f10-finding-blocks",
    cwd: r.cwd,
    seedText: seed(rejRows),
    seedCount: rejRows.length,
    argv: rebaseArgs(ref, r.newBase, r.rebased2, `${r.base}..${r.head2}`),
    deferSubstr: "text_only_paths",
    expectRc: 1,
    expectOutSubstr: "resolve all findings",
  });

  // Case 2: clean review on b..h1, notes.md-only commit b..h2 -> Python accepts --rebase-from b..h2
  const okRows = [
    implRow(ref, r.base, r.head1),
    implRow(ref, r.base, r.head2),
    revRow(ref, "r1", r.base, r.head1),
    implRow(ref, r.newBase, r.rebased2),
  ];
  verifyDeferredParity({
    label: "f10-clean-text-only-ok",
    cwd: r.cwd,
    seedText: seed(okRows),
    seedCount: okRows.length,
    argv: rebaseArgs(ref, r.newBase, r.rebased2, `${r.base}..${r.head2}`),
    deferSubstr: "text_only_paths",
    expectRc: 0,
    expectOutSubstr: "action: review complete",
  });
});

void test("O18-3 interaction: --rebase-from --land and --delta-from --land defer pre-write with 0 rows written", () => {
  const r = makeRepo("land-defer");
  const git = (...args: string[]) =>
    assert.equal(spawnSync("git", args, { cwd: r.cwd, env: COMMIT_ENV }).status, 0);
  git("remote", "add", "origin", "https://github.com/org/demo.git");
  git("update-ref", "refs/remotes/origin/main", r.base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const ref = "github.com/org/demo#42";
  const check = (label: string, argv: readonly string[], expectReason: string) => {
    const sb = makeSandbox(label, "");
    const beforeFiles = readdirSync(sb.cfg).sort();
    const landEnv: Record<string, string> = { ...sb.env };
    delete landEnv.GIT_CONFIG_GLOBAL;
    const res = runReviewRoundCommand(
      [
        ...argv,
        "--land",
        "--adapter",
        "/bin/true",
        "--repo-dir",
        r.cwd,
        "--ledger",
        sb.ledger,
        "--catalog",
        sb.catalog,
        "--now",
        "2026-12-25T10:00:00Z",
      ],
      { cwd: r.cwd, home: sb.home, env: { ...landEnv, AO_ALLOW_PYTHON: "0" } },
    );
    assert.equal(res.status, "defer", `${label}: ${JSON.stringify(res)}`);
    assert.equal(res.reason, expectReason);
    assert.equal(readRows(sb.ledger).length, 0, `${label}: 0 rows written`);
    assert.deepEqual(readdirSync(sb.cfg).sort(), beforeFiles, `${label}: 0 lock/extra files`);
  };
  check(
    "land-rebase",
    rebaseArgs(ref, r.newBase, r.rebased1, `${r.base}..${r.head1}`),
    "--rebase-from --land",
  );
  check(
    "land-delta",
    [
      "--ref",
      ref,
      "--run-id",
      "rx",
      "--result",
      "clean",
      "--base",
      r.base,
      "--head",
      r.head2,
      "--delta-from",
      r.head1,
      "--implementer",
      "impl-a",
      "--reviewer",
      "p2:rev-b@high",
      "--evidence",
      "evx",
    ],
    "--delta-from --land",
  );
});

function makeChainRepo(name: string) {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const commit = (file: string, content: string, msg: string) => {
    writeFileSync(join(cwd, file), content);
    git("add", file);
    git("commit", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  git("init", "-b", "main");
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(cwd, "app.ts"), "export const v = 0;\n");
  writeFileSync(join(cwd, "other.ts"), "export const o = 0;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const h1 = commit("app.ts", "export const v = 1;\n", "c1");
  const h2 = commit("app.ts", "export const v = 2;\n", "c2");
  const h3 = commit("app.ts", "export const v = 3;\n", "c3");
  const h4 = commit("app.ts", "export const v = 4;\n", "c4");
  git("checkout", "-b", "rebased", base);
  const newBase = commit("other.ts", "export const o = 1;\n", "main-advance");
  commit("app.ts", "export const v = 1;\n", "c1-r");
  commit("app.ts", "export const v = 2;\n", "c2-r");
  const r3 = commit("app.ts", "export const v = 3;\n", "c3-r");
  const r4 = commit("app.ts", "export const v = 4;\n", "c4-r");
  return { cwd, base, h1, h2, h3, h4, newBase, r3, r4 };
}

void test("R1 F1: inherited multi-hop delta resolution defers pre-lock and matches Python (unreceipted reject + receipted accept)", () => {
  const r = makeChainRepo("r1-f1-chain");
  const ref = "feat-r1-f1";
  const finding = { result: "findings", finding_classes: { security: 1 } };
  const baseRows = [
    implRow(ref, r.base, r.h3),
    revRow(ref, "r1", r.base, r.h1, finding),
    revRow(ref, "r2", r.base, r.h2, {
      delta_from: r.h1,
      resolves: ["r1"],
      ts: "2026-12-25T09:06:00+00:00",
    }),
    revRow(ref, "r3", r.base, r.h3, { delta_from: r.h2, ts: "2026-12-25T09:07:00+00:00" }),
    implRow(ref, r.newBase, r.r3),
  ];
  verifyDeferredParity({
    label: "r1-f1-unreceipted",
    cwd: r.cwd,
    seedText: seed(baseRows),
    seedCount: baseRows.length,
    argv: rebaseArgs(ref, r.newBase, r.r3, `${r.base}..${r.h3}`),
    deferSubstr: "complex historical rebase-from",
    expectRc: 1,
    expectOutSubstr: "r1",
  });
  const receipted = [implRow(ref, r.base, r.h2), ...baseRows];
  verifyDeferredParity({
    label: "r1-f1-receipted",
    cwd: r.cwd,
    seedText: seed(receipted),
    seedCount: receipted.length,
    argv: rebaseArgs(ref, r.newBase, r.r3, `${r.base}..${r.h3}`),
    deferSubstr: "complex historical rebase-from",
    expectRc: 0,
    expectOutSubstr: "action: review complete",
  });
});

void test("R1 F2: nested resolution inside wide delta defers pre-lock and matches Python", () => {
  const r = makeChainRepo("r1-f2-nested");
  const ref = "feat-r1-f2";
  const finding = { result: "findings", finding_classes: { security: 1 } };
  const rows = [
    implRow(ref, r.base, r.h3),
    implRow(ref, r.base, r.h4),
    revRow(ref, "r0", r.base, r.h1),
    revRow(ref, "r1", r.base, r.h2, { ...finding, ts: "2026-12-25T09:06:00+00:00" }),
    revRow(ref, "r2", r.base, r.h3, {
      delta_from: r.h2,
      resolves: ["r1"],
      ts: "2026-12-25T09:07:00+00:00",
    }),
    revRow(ref, "r3", r.base, r.h4, { delta_from: r.h1, ts: "2026-12-25T09:08:00+00:00" }),
    implRow(ref, r.newBase, r.r4),
  ];
  verifyDeferredParity({
    label: "r1-f2-nested",
    cwd: r.cwd,
    seedText: seed(rows),
    seedCount: rows.length,
    argv: rebaseArgs(ref, r.newBase, r.r4, `${r.base}..${r.h4}`),
    deferSubstr: "complex historical rebase-from",
    expectRc: 0,
    expectOutSubstr: "action: review complete",
  });
});

void test("#3033 F4: later delta must not expand an earlier review's coverage", () => {
  const r = makeChainRepo("late-delta");
  const ref = "late-delta";
  const rows = [
    implRow(ref, r.base, r.h1),
    implRow(ref, r.base, r.h2),
    implRow(ref, r.base, r.h3),
    implRow(ref, r.newBase, r.r3),
    revRow(ref, "r1", r.base, r.h1, { result: "findings", finding_classes: { security: 1 } }),
    revRow(ref, "r2", r.base, r.h2, { ts: "2026-12-25T09:06:00+00:00" }),
    revRow(ref, "r3", r.base, r.h3, { delta_from: r.h2, ts: "2026-12-25T09:07:00+00:00" }),
    revRow(ref, "r4", r.base, r.h2, { delta_from: r.h1, ts: "2026-12-25T09:08:00+00:00" }),
  ];
  for (const history of [rows.slice(0, -1), rows]) {
    verifyDeferredParity({
      label: `f4-late-delta-${history.length}`,
      cwd: r.cwd,
      seedText: seed(history),
      seedCount: history.length,
      argv: rebaseArgs(ref, r.newBase, r.r3, `${r.base}..${r.h3}`),
      deferSubstr: "complex historical rebase-from",
      expectRc: 0,
      expectOutSubstr: "action: review complete",
    });
  }
});

for (const [label, extra] of [
  ["follow-up", { finding_classes: { "follow-up": 1 } }],
  ["security", { finding_classes: { security: 1 } }],
  ["redesign", { carb_decision: "redesign-required" }],
] as const) {
  void test(`#3036 F1: clean review with ${label} still blocks rebase`, () => {
    const ref = `clean-${label}`;
    const r = makeRepo(ref, '{"block_followups_before_cap":true}');
    const rows = [
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1, extra),
      implRow(ref, r.newBase, r.rebased1),
    ];
    verifyDeferredParity({
      label: ref,
      cwd: r.cwd,
      seedText: seed(rows),
      seedCount: rows.length,
      argv: rebaseArgs(ref, r.newBase, r.rebased1, `${r.base}..${r.head1}`),
      deferSubstr: "complex historical rebase-from",
      expectRc: 1,
      expectOutSubstr: "resolve all findings",
    });
  });
}

void test("#3036 F2: equivalent review qualifies before an exact implementer-run review", () => {
  const ref = "mixed-history";
  const r = makeRepo(ref);
  const { git } = r;
  git("checkout", "-b", "next", r.newBase);
  writeFileSync(join(r.cwd, "other.ts"), "export const o = 3;\n");
  git("commit", "-am", "advance again");
  const base = git("rev-parse", "HEAD");
  git("cherry-pick", r.rebased1);
  const head = git("rev-parse", "HEAD");
  const rows = [
    implRow(ref, r.base, r.head1),
    revRow(ref, "r1", r.base, r.head1),
    implRow(ref, r.newBase, r.rebased1),
    { ...implRow(ref, r.newBase, r.rebased1), event: "complete", run_id: "r2" },
    revRow(ref, "r2", r.newBase, r.rebased1, { ts: "2026-12-25T09:06:00+00:00" }),
    implRow(ref, base, head),
  ];
  verifyDeferredParity({
    label: ref,
    cwd: r.cwd,
    seedText: seed(rows),
    seedCount: rows.length,
    argv: rebaseArgs(ref, base, head, `${r.newBase}..${r.rebased1}`),
    deferSubstr: "non-exact historical rebase-from",
    expectRc: 0,
    expectOutSubstr: "action: review complete",
  });
});
