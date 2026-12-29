// NP-1c-2: autonomous AO_ALLOW_PYTHON=0 tests for --delta-from, --rebase-from, and validateReviewEvidence.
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
import { parseReviewRound } from "../shared/namespace.ts";
import { nodeRoundCapPorts, runReviewRound, type Row } from "./entry.ts";

const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-np1c2-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
  AO_ALLOW_PYTHON: "0",
  AO_HOST_ID: "host-np1c2",
  AO_LEDGER_INDEX: "0",
  AO_NO_DAEMON: "1",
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
        .map((line) => JSON.parse(line) as Row);

function makeRepo(name: string) {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
  writeFileSync(join(cwd, "other.ts"), "export const o = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 2;\n");
  git("add", ".");
  git("commit", "-m", "c1");
  const head1 = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 3;\n");
  git("add", ".");
  git("commit", "-m", "c2");
  return { cwd, base, head1, head2: git("rev-parse", "HEAD"), git };
}

function makeSandbox(name: string, assetsText = "preferences:\n  review:\n    max_rounds: 3\n") {
  const home = join(TEMP, `sb-${name}`, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, ledger, catalog] = [
    join(cfg, "assets.yaml"),
    join(cfg, "ledger.jsonl"),
    join(cfg, "catalog.yaml"),
  ];
  writeFileSync(assets, assetsText);
  writeFileSync(ledger, "");
  writeFileSync(catalog, TEST_CATALOG);
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
  };
  return { home, assets, ledger, catalog, env };
}

function runCap(argv: readonly string[], cwd: string, sb: ReturnType<typeof makeSandbox>) {
  const full = [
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
  const parsed = parseReviewRound(["review-round", ...full], { cwd, home: sb.home });
  assert.equal(parsed.status, "ok", JSON.stringify(parsed));
  const out: string[] = [];
  const rc = runReviewRound(
    parsed.namespace,
    nodeRoundCapPorts(parsed.namespace, { env: sb.env, cwd, print: (l) => out.push(l) }),
  );
  return { rc, out, text: out.join("\n") };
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
const rebaseArgs = (
  ref: string,
  runId: string,
  base: string,
  head: string,
  old: string,
  extra: readonly string[] = [],
) => [
  "--ref",
  ref,
  "--run-id",
  runId,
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
  `ev-${runId}`,
  ...extra,
];

function makeRebasedPair(name: string) {
  const repo = makeRepo(name);
  repo.git("checkout", "-b", "main-move", repo.base);
  writeFileSync(join(repo.cwd, "other.ts"), "export const o = 2;\n");
  repo.git("add", "other.ts");
  repo.git("commit", "-m", "main-advance");
  const newBase = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.cwd, "app.ts"), "export const v = 2;\n");
  repo.git("add", "app.ts");
  repo.git("commit", "-m", "c1-rebased");
  const rebasedHead = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.cwd, "app.ts"), "export const v = 20;\n");
  repo.git("add", "app.ts");
  repo.git("commit", "-m", "c1-fix-after-rebase");
  return { ...repo, newBase, rebasedHead, rebasedFix: repo.git("rev-parse", "HEAD") };
}

void test("NP-1c-2: --rebase-from clean range-diff and --rebase-from + --delta-from record scope: range-diff natively", () => {
  const [repo, sb] = [makeRebasedPair("rebase-ok"), makeSandbox("rebase-ok")];
  const ref = "PR-101";
  writeFileSync(
    sb.ledger,
    seed([
      implRow(ref, repo.base, repo.head1),
      revRow(ref, "r1", repo.base, repo.head1),
      implRow(ref, repo.newBase, repo.rebasedHead),
    ]),
  );
  const res = runCap(
    rebaseArgs(ref, "r2", repo.newBase, repo.rebasedHead, `${repo.base}..${repo.head1}`),
    repo.cwd,
    sb,
  );
  assert.equal(res.rc, 0, res.text);
  const rec = readRows(sb.ledger)
    .filter((r) => r.event === "review-round")
    .at(-1);
  assert.deepEqual(
    [rec?.scope, rec?.old_base, rec?.old_head, rec?.base, rec?.head],
    ["range-diff", repo.base, repo.head1, repo.newBase, repo.rebasedHead],
  );

  const sb2 = makeSandbox("rebase-delta-ok");
  const ref2 = "PR-102";
  writeFileSync(
    sb2.ledger,
    seed([
      implRow(ref2, repo.base, repo.head1),
      revRow(ref2, "r1", repo.base, repo.head1),
      implRow(ref2, repo.newBase, repo.rebasedFix),
    ]),
  );
  const res2 = runCap(
    rebaseArgs(ref2, "r2", repo.newBase, repo.rebasedFix, `${repo.base}..${repo.head1}`, [
      "--delta-from",
      repo.rebasedHead,
    ]),
    repo.cwd,
    sb2,
  );
  assert.equal(res2.rc, 0, res2.text);
  const rec2 = readRows(sb2.ledger)
    .filter((r) => r.event === "review-round")
    .at(-1);
  assert.deepEqual(
    [rec2?.scope, rec2?.delta_from, rec2?.old_head],
    ["range-diff", repo.rebasedHead, repo.head1],
  );
});

void test("NP-1c-2: --rebase-from with --resolves without --delta-from rejects canonically", () => {
  const [repo, sb] = [makeRebasedPair("rebase-res"), makeSandbox("rebase-res")];
  const ref = "PR-103";
  const finding = { result: "findings", finding_classes: { security: 1 } };
  writeFileSync(
    sb.ledger,
    seed([
      implRow(ref, repo.base, repo.head1),
      revRow(ref, "r1", repo.base, repo.head1, finding),
      revRow(ref, "r1-same", repo.newBase, repo.rebasedHead, finding),
      implRow(ref, repo.newBase, repo.rebasedHead),
    ]),
  );

  const rebasedErr = runCap(
    rebaseArgs(ref, "r2", repo.newBase, repo.rebasedHead, `${repo.base}..${repo.head1}`, [
      "--resolves",
      "r1",
    ]),
    repo.cwd,
    sb,
  );
  assert.equal(rebasedErr.rc, 1, rebasedErr.text);
  assert.ok(
    rebasedErr.text.includes(`review the full range ${repo.newBase}..${repo.rebasedHead}`),
    rebasedErr.text,
  );
  assert.ok(rebasedErr.text.includes("--resolves r1"), rebasedErr.text);

  const sameBaseErr = runCap(
    rebaseArgs(ref, "r3", repo.newBase, repo.rebasedHead, `${repo.base}..${repo.head1}`, [
      "--resolves",
      "r1-same",
    ]),
    repo.cwd,
    sb,
  );
  assert.equal(sameBaseErr.rc, 1, sameBaseErr.text);
  assert.ok(
    sameBaseErr.text.includes("covers only the range-diff; record a full review with"),
    sameBaseErr.text,
  );
});

void test("NP-1c-2: --rebase-from rejects dropped commit, unmatched new commit, and missing scope", () => {
  const repo = makeRebasedPair("rebase-rejects");
  const ref = "PR-104";
  const sb1 = makeSandbox("rebase-drop");
  writeFileSync(
    sb1.ledger,
    seed([
      implRow(ref, repo.base, repo.head2),
      revRow(ref, "r1", repo.base, repo.head2),
      implRow(ref, repo.newBase, repo.rebasedHead),
    ]),
  );
  const dropped = runCap(
    rebaseArgs(ref, "r2", repo.newBase, repo.rebasedHead, `${repo.base}..${repo.head2}`),
    repo.cwd,
    sb1,
  );
  assert.equal(dropped.rc, 1, dropped.text);
  assert.ok(dropped.text.includes("review other dropped commits"), dropped.text);

  const sb2 = makeSandbox("rebase-unmatched");
  writeFileSync(
    sb2.ledger,
    seed([
      implRow(ref, repo.base, repo.head1),
      revRow(ref, "r1", repo.base, repo.head1),
      implRow(ref, repo.newBase, repo.rebasedFix),
    ]),
  );
  const unmatched = runCap(
    rebaseArgs(ref, "r2", repo.newBase, repo.rebasedFix, `${repo.base}..${repo.head1}`),
    repo.cwd,
    sb2,
  );
  assert.equal(unmatched.rc, 1, unmatched.text);
  assert.ok(
    unmatched.text.includes("git range-diff omits the content of unmatched new commits") &&
      unmatched.text.includes(`--delta-from ${repo.rebasedHead}`),
    unmatched.text,
  );

  const sb3 = makeSandbox("rebase-noscope");
  writeFileSync(
    sb3.ledger,
    seed([implRow(ref, repo.base, repo.head1), revRow(ref, "r1", repo.base, repo.head1)]),
  );
  const noScope = runCap(
    rebaseArgs(ref, "r2", repo.newBase, repo.rebasedHead, `${repo.base}..${repo.head1}`),
    repo.cwd,
    sb3,
  );
  assert.equal(noScope.rc, 1, noScope.text);
  assert.ok(
    noScope.text.includes(`record scope for ${repo.newBase}..${repo.rebasedHead}`),
    noScope.text,
  );
});

void test("NP-1c-2: --delta-from + --resolves validates linear fixes, empty delta, unreviewed merge, uncovered base, and outside range", () => {
  const repo = makeRepo("delta-resolves");
  const ref = "PR-105";
  const finding = revRow(ref, "r1", repo.base, repo.head1, {
    result: "findings",
    finding_classes: { security: 1 },
  });
  const deltaCmd = (head: string, extra: readonly string[]) => [
    "--ref",
    ref,
    "--run-id",
    "r2",
    "--result",
    "clean",
    "--base",
    repo.base,
    "--head",
    head,
    "--evidence",
    "ev2",
    ...extra,
  ];

  // 1. Valid linear delta fixing prior finding -> passes natively
  const sbOk = makeSandbox("delta-ok");
  writeFileSync(sbOk.ledger, seed([finding]));
  const ok = runCap(
    deltaCmd(repo.head2, ["--delta-from", repo.head1, "--resolves", "r1"]),
    repo.cwd,
    sbOk,
  );
  assert.equal(ok.rc, 0, ok.text);
  const saved = readRows(sbOk.ledger)
    .filter((r) => r.event === "review-round")
    .at(-1);
  assert.deepEqual([saved?.delta_from, saved?.resolves], [repo.head1, ["r1"]]);

  // 2. Empty delta -> rejected canonically
  repo.git("checkout", "-b", "empty-delta", repo.head1);
  repo.git("commit", "--allow-empty", "-m", "noop");
  const emptyHead = repo.git("rev-parse", "HEAD");
  const sbEmpty = makeSandbox("delta-empty");
  writeFileSync(sbEmpty.ledger, seed([finding]));
  const empty = runCap(
    deltaCmd(emptyHead, ["--delta-from", repo.head1, "--resolves", "r1"]),
    repo.cwd,
    sbEmpty,
  );
  assert.equal(empty.rc, 1, empty.text);
  assert.ok(
    empty.text.includes(`delta ${repo.head1}..${emptyHead} is empty; cannot resolve r1`),
    empty.text,
  );

  // 3. Unreviewed merge in delta -> rejected canonically
  repo.git("checkout", "-b", "side-branch", repo.base);
  writeFileSync(join(repo.cwd, "other.ts"), "export const o = 99;\n");
  repo.git("add", "other.ts");
  repo.git("commit", "-m", "side-commit");
  const sideSha = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "-b", "merge-delta", repo.head1);
  repo.git("merge", "--no-ff", "-m", "merge-side", sideSha);
  const mergeSha = repo.git("rev-parse", "HEAD");
  const sbMerge = makeSandbox("delta-merge");
  writeFileSync(sbMerge.ledger, seed([finding]));
  const merged = runCap(
    deltaCmd(mergeSha, ["--delta-from", repo.head1, "--resolves", "r1"]),
    repo.cwd,
    sbMerge,
  );
  assert.equal(merged.rc, 1, merged.text);
  assert.ok(
    merged.text.includes(`delta ${repo.head1}..${mergeSha} spans unreviewed merge ${mergeSha}`),
    merged.text,
  );

  // 4. Uncovered --delta-from -> canonical refusal
  const sbUncov = makeSandbox("delta-uncov");
  const uncov = runCap(deltaCmd(repo.head2, ["--delta-from", repo.head1]), repo.cwd, sbUncov);
  assert.equal(uncov.rc, 1, uncov.text);
  assert.ok(uncov.text.includes(`record the review of ${repo.head1} first`), uncov.text);

  // 5. Full review cross-range --resolves on same base -> outside range
  const sbOut = makeSandbox("delta-outside");
  writeFileSync(sbOut.ledger, seed([finding]));
  const outside = runCap(deltaCmd(repo.head2, ["--resolves", "r1"]), repo.cwd, sbOut);
  assert.equal(outside.rc, 1, outside.text);
  assert.ok(outside.text.includes("--resolves r1 is outside review r2's range"), outside.text);
});
