// NP-1c-2: differential parity tests comparing TS review-round range-evidence against Python (AO_ENGINE=python).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-np1c2-diff-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
  AO_HOST_ID: "host-diff",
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

function makeRepo(name: string) {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const commitFile = (file: string, content: string, msg: string) => {
    writeFileSync(join(cwd, file), content);
    git("add", file);
    git("commit", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  git("init", "-b", "main");
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
  writeFileSync(join(cwd, "other.ts"), "export const o = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const head1 = commitFile("app.ts", "export const v = 2;\n", "c1");
  const head2 = commitFile("app.ts", "export const v = 3;\n", "c2");

  git("checkout", "-b", "empty-delta", head1);
  git("commit", "--allow-empty", "-m", "noop");
  const emptyHead = git("rev-parse", "HEAD");

  git("checkout", "-b", "side-branch", base);
  const sideSha = commitFile("other.ts", "export const o = 99;\n", "side-commit");
  git("checkout", "-b", "merge-delta", head1);
  git("merge", "--no-ff", "-m", "merge-side", sideSha);
  const mergeSha = git("rev-parse", "HEAD");
  // Pre-delta merge followed by whitespace-only edit (rejected) vs substantive edit (accepted)
  const wsOnlyHead = commitFile("app.ts", "export const v = 2;   \n", "ws-only");
  git("checkout", "-b", "subst-after-merge", mergeSha);
  const substHead = commitFile("app.ts", "export const v = 42;\n", "real-fix");
  git("checkout", "-b", "bom-after-merge", mergeSha);
  const bomHead = commitFile("app.ts", "\uFEFFexport const v = 2;\n", "bom-only");

  git("checkout", "-b", "main-move", base);
  const newBase = commitFile("other.ts", "export const o = 2;\n", "main-advance");
  const rebasedHead = commitFile("app.ts", "export const v = 2;\n", "c1-rebased");
  const rebasedFix = commitFile("app.ts", "export const v = 20;\n", "c1-fix-after-rebase");

  // Rebased pair for 2-commit range (base..head2 -> newBase..rebasedH2) for F1
  git("checkout", "-b", "rebased-h2", newBase);
  commitFile("app.ts", "export const v = 2;\n", "c1-r");
  const rebasedH2 = commitFile("app.ts", "export const v = 3;\n", "c2-r");

  // Automatic merge of newBase into head1 (am), then rebased onto base2 (F3)
  git("checkout", "-b", "auto-merge", head1);
  git("merge", "--no-edit", newBase);
  const autoMerge = git("rev-parse", "HEAD");
  git("checkout", "-b", "main-move-2", newBase);
  const base2 = commitFile("other.ts", "export const o = 3;\n", "main-advance-2");
  const rebasedFromAm = commitFile("app.ts", "export const v = 2;\n", "c1-rebased-2");

  return {
    cwd,
    base,
    head1,
    head2,
    emptyHead,
    mergeSha,
    wsOnlyHead,
    substHead,
    bomHead,
    newBase,
    rebasedHead,
    rebasedFix,
    rebasedH2,
    autoMerge,
    base2,
    rebasedFromAm,
  };
}

function makeSandbox(name: string, seedText: string, maxRounds = 3) {
  const home = join(TEMP, `sb-${name}`, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, ledger, catalog] = [
    join(cfg, "assets.yaml"),
    join(cfg, "ledger.jsonl"),
    join(cfg, "catalog.yaml"),
  ];
  writeFileSync(assets, `preferences:\n  review:\n    max_rounds: ${maxRounds}\n`);
  writeFileSync(ledger, seedText);
  writeFileSync(catalog, TEST_CATALOG);
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
  };
  return { home, assets, ledger, catalog, env };
}

const seed = (rows: readonly Row[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");
const implRow = (ref: string, base: string, head: string): Row => ({
  event: "implementation",
  repo: "demo",
  ref,
  base,
  head,
  role: "implementer",
  provider: "p1",
  model: "impl-a",
  effort: "high",
  family: "fam-a",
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

const tailArgs = (cwd: string, sb: ReturnType<typeof makeSandbox>, argv: readonly string[]) => [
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

function compareCase(
  label: string,
  cwd: string,
  seedText: string,
  argv: readonly string[],
  expectRc?: number,
  extra?: { maxRounds?: number; expectOut?: string; deferred?: string },
) {
  const maxR = extra?.maxRounds ?? 3;
  const [sbTs, sbPy] = [
    makeSandbox(`${label}-ts`, seedText, maxR),
    makeSandbox(`${label}-py`, seedText, maxR),
  ];
  const tsArgs = tailArgs(cwd, sbTs, argv);
  const parsed = parseReviewRound(["review-round", ...tsArgs], { cwd, home: sbTs.home });
  assert.equal(parsed.status, "ok", `${label}: ${JSON.stringify(parsed)}`);
  const out: string[] = [];
  const run = () =>
    runReviewRound(
      parsed.namespace,
      nodeRoundCapPorts(parsed.namespace, {
        env: { ...sbTs.env, AO_ALLOW_PYTHON: "0" },
        cwd,
        print: (l) => out.push(l),
      }),
    );
  let tsRc: number | null;
  let handoff: string | undefined;
  if (extra?.deferred !== undefined) {
    const files = () => readdirSync(sbTs.home, { recursive: true, encoding: "utf8" }).sort();
    const before = files();
    const reason = extra.deferred;
    assert.throws(run, (e: unknown) => e instanceof Error && e.message.includes(reason), label);
    assert.deepEqual(files(), before, label);
    assert.equal(readFileSync(sbTs.ledger, "utf8"), seedText, label);
    const cli = spawnSync(
      process.execPath,
      [join(ROOT, "engine/src/cli.ts"), "review-round", ...tsArgs],
      {
        cwd,
        env: { ...sbTs.env, AO_ENGINE: "ts" },
        encoding: "utf8",
      },
    );
    tsRc = cli.status;
    handoff = cli.stdout;
  } else tsRc = run();
  const py = spawnSync("python3", ["-B", ORCH, "review-round", ...tailArgs(cwd, sbPy, argv)], {
    cwd,
    env: { ...sbPy.env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  const norm = (text: string, sb: ReturnType<typeof makeSandbox>) =>
    text.replaceAll(sb.ledger, "<L>").replaceAll(sb.catalog, "<C>").replaceAll(sb.assets, "<A>");
  const tsStdout = norm(handoff ?? out.map((l) => `${l}\n`).join(""), sbTs);
  const pyStdout = norm(py.stdout, sbPy);
  assert.deepEqual(
    [tsRc, tsStdout],
    [py.status ?? 1, pyStdout],
    `${label}: stdout/rc mismatch (stderr=${py.stderr})`,
  );
  if (expectRc !== undefined) assert.equal(tsRc, expectRc, `${label}: expected rc=${expectRc}`);
  if (extra?.expectOut !== undefined)
    assert.ok(
      tsStdout.includes(extra.expectOut),
      `${label}: missing ${extra.expectOut}: ${tsStdout}`,
    );
  assert.deepEqual(readRows(sbTs.ledger), readRows(sbPy.ledger), `${label}: ledger rows mismatch`);
}

const complex = "complex historical rebase-from";
const nonExact = "non-exact historical rebase-from";
const pairs = (...kv: readonly [string, string][]): string[] => kv.flat();
const rebaseArgv = (
  ref: string,
  runId: string,
  base: string,
  head: string,
  old: string,
  extra: string[] = [],
) =>
  pairs(
    ["--ref", ref],
    ["--run-id", runId],
    ["--result", "clean"],
    ["--base", base],
    ["--head", head],
    ["--rebase-from", old],
    ["--implementer", "impl-a"],
    ["--reviewer", "p2:rev-b@high"],
    ["--evidence", `ev-${runId}`],
  ).concat(extra);

void test("NP-1c-2 differential parity against AO_ENGINE=python across rebase-from and delta-from scenarios", () => {
  const r = makeRepo("parity");
  const ref = "feat-201";
  const finding = { result: "findings", finding_classes: { security: 1 } };
  const rebaseBase = (
    runId: string,
    base: string,
    head: string,
    old: string,
    extra: string[] = [],
  ) => rebaseArgv(ref, runId, base, head, old, extra);
  const deltaBase = (head: string, extra: string[]) =>
    pairs(
      ["--ref", ref],
      ["--run-id", "r2"],
      ["--result", "clean"],
      ["--base", r.base],
      ["--head", head],
      ["--evidence", "ev2"],
    ).concat(extra);

  compareCase(
    "unreviewed",
    r.cwd,
    seed([implRow(ref, r.newBase, r.rebasedHead)]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`),
    1,
    { expectOut: "before using --rebase-from" },
  );
  compareCase(
    "rebase-clean",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      implRow(ref, r.newBase, r.rebasedHead),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`),
  );
  compareCase(
    "rebase-delta-prefix",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      implRow(ref, r.newBase, r.rebasedFix),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedFix, `${r.base}..${r.head1}`, [
      "--delta-from",
      r.rebasedHead,
    ]),
  );
  compareCase(
    "rebase-resolves-rebased",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1, finding),
      implRow(ref, r.newBase, r.rebasedHead),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`, ["--resolves", "r1"]),
    1,
    { deferred: complex },
  );
  compareCase(
    "rebase-resolves-samebase",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.newBase, r.rebasedHead, finding),
      implRow(ref, r.newBase, r.rebasedHead),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`, ["--resolves", "r1"]),
    1,
    { deferred: complex },
  );
  compareCase(
    "rebase-dropped-commit",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head2),
      revRow(ref, "r1", r.base, r.head2),
      implRow(ref, r.newBase, r.rebasedHead),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head2}`),
  );
  compareCase(
    "rebase-unmatched-new",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      implRow(ref, r.newBase, r.rebasedFix),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedFix, `${r.base}..${r.head1}`),
  );
  compareCase(
    "rebase-missing-scope",
    r.cwd,
    seed([implRow(ref, r.base, r.head1), revRow(ref, "r1", r.base, r.head1)]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`),
  );
  compareCase(
    "delta-resolves-ok",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    deltaBase(r.head2, ["--delta-from", r.head1, "--resolves", "r1"]),
  );
  compareCase(
    "delta-resolves-empty",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    deltaBase(r.emptyHead, ["--delta-from", r.head1, "--resolves", "r1"]),
  );
  compareCase(
    "delta-resolves-unreviewed-merge",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    deltaBase(r.mergeSha, ["--delta-from", r.head1, "--resolves", "r1"]),
  );
  compareCase("delta-uncovered", r.cwd, "", deltaBase(r.head2, ["--delta-from", r.head1]));
  compareCase(
    "cross-range-outside",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    deltaBase(r.head2, ["--resolves", "r1"]),
  );
  compareCase(
    "cross-range-rebased-ok",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    [
      "--ref",
      ref,
      "--run-id",
      "r2",
      "--result",
      "clean",
      "--base",
      r.newBase,
      "--head",
      r.rebasedHead,
      "--resolves",
      "r1",
      "--evidence",
      "ev2",
    ],
  );
  compareCase(
    "pre-merge-ws-only-rejected",
    r.cwd,
    seed([
      revRow(ref, "r1", r.base, r.head1, finding),
      revRow(ref, "r-m", r.base, r.mergeSha, { delta_from: r.head1 }),
    ]),
    deltaBase(r.wsOnlyHead, ["--delta-from", r.mergeSha, "--resolves", "r1"]),
    1,
  );
  compareCase(
    "pre-merge-substantive-ok",
    r.cwd,
    seed([
      revRow(ref, "r1", r.base, r.head1, finding),
      revRow(ref, "r-m", r.base, r.mergeSha, { delta_from: r.head1 }),
    ]),
    deltaBase(r.substHead, ["--delta-from", r.mergeSha, "--resolves", "r1"]),
    0,
  );
  // F5: BOM-only change after pre-delta merge is substantive (TextDecoder ignoreBOM: true)
  compareCase(
    "f5-pre-merge-bom-only-ok",
    r.cwd,
    seed([
      revRow(ref, "r1", r.base, r.head1, finding),
      revRow(ref, "r-m", r.base, r.mergeSha, { delta_from: r.head1 }),
    ]),
    deltaBase(r.bomHead, ["--delta-from", r.mergeSha, "--resolves", "r1"]),
    0,
  );
  // F1: unresolved finding on delta predecessor must block --rebase-from (amend/re-review advice)
  compareCase(
    "f1-unresolved-delta-finding",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head2),
      revRow(ref, "r1", r.base, r.head1, finding),
      revRow(ref, "r2", r.base, r.head2, { delta_from: r.head1 }),
      implRow(ref, r.newBase, r.rebasedH2),
    ]),
    rebaseBase("rx", r.newBase, r.rebasedH2, `${r.base}..${r.head2}`),
    1,
    { deferred: complex },
  );
  // F1/F3: late finding on delta predecessor after clean delta must block --rebase-from naming r3
  compareCase(
    "f1-late-delta-finding",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head2),
      revRow(ref, "r1", r.base, r.head1, finding),
      revRow(ref, "r2", r.base, r.head2, { delta_from: r.head1, resolves: ["r1"] }),
      revRow(ref, "r3", r.base, r.head1, finding),
      implRow(ref, r.newBase, r.rebasedH2),
    ]),
    rebaseBase("rx", r.newBase, r.rebasedH2, `${r.base}..${r.head2}`),
    1,
    { deferred: complex, maxRounds: 10, expectOut: "r3" },
  );
  // F3: rebase after automatic merge under default chain_automatic_merges=True reads author from b0..h1
  compareCase(
    "f3-rebase-after-auto-merge",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      implRow(ref, r.base2, r.rebasedFromAm),
    ]),
    rebaseBase("rx", r.base2, r.rebasedFromAm, `${r.newBase}..${r.autoMerge}`),
    0,
    { deferred: nonExact },
  );
  // F4: conflicting historical scope receipt on an earlier range-diff does not crash checkedRangeDiffs
  compareCase(
    "f4-conflicting-historical-scope",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      implRow(ref, r.newBase, r.rebasedHead),
      { ...implRow(ref, r.newBase, r.rebasedHead), effort: "medium" },
      revRow(ref, "r-bad", r.newBase, r.rebasedHead, {
        scope: "range-diff",
        old_base: r.base,
        old_head: r.head1,
      }),
      implRow(ref, r.base2, r.rebasedFromAm),
    ]),
    rebaseBase("rx", r.base2, r.rebasedFromAm, `${r.base}..${r.head1}`),
    0,
    { deferred: complex },
  );
  // F7: earlier clean equivalent review stops counting after a later non-matching review (_ordered_coverage)
  compareCase(
    "f7-ordered-coverage-blocks-stale-equiv",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      revRow(ref, "r2", r.base, r.head2, finding),
      implRow(ref, r.newBase, r.rebasedHead),
      implRow(ref, r.base2, r.rebasedFromAm),
    ]),
    rebaseBase("rx", r.base2, r.rebasedFromAm, `${r.newBase}..${r.rebasedHead}`),
    1,
    { deferred: complex },
  );
  // F7: automatic-merge variant (b0..h1 clean, then unrelated b0..h2 clean, then --rebase-from b1..am1)
  compareCase(
    "f7-ordered-coverage-blocks-stale-auto-merge",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      revRow(ref, "r2", r.base, r.head2),
      implRow(ref, r.newBase, r.autoMerge),
      implRow(ref, r.base2, r.rebasedFromAm),
    ]),
    rebaseBase("rx", r.base2, r.rebasedFromAm, `${r.newBase}..${r.autoMerge}`),
    1,
    { deferred: nonExact },
  );
});

void test("F8: unbound review after matching range defers pre-lock (0 rows written) and matches Python", () => {
  const r = makeRepo("f8-unbound");
  const ref = "feat-202";
  const {
    base: _b,
    head: _h,
    ...unbound
  } = revRow(ref, "r2-unbound", r.base, r.head1, {
    ts: "2026-12-25T09:06:00+00:00",
  });
  const f8Seed = seed([
    implRow(ref, r.base, r.head1),
    revRow(ref, "r1", r.base, r.head1),
    unbound,
    implRow(ref, r.newBase, r.rebasedHead),
  ]);
  const f8Argv = rebaseArgv(ref, "rx", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`);
  compareCase("f8", r.cwd, f8Seed, f8Argv, 1, {
    deferred: complex,
    expectOut: "record range evidence for the latest unbound review",
  });
});
