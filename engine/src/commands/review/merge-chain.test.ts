// Autonomous tests (AO_ALLOW_PYTHON=0, 0 Python calls) for merge-chain.ts and --merge-from
// review-round recording: single clean merge, chained automatic merge + leading rewrite,
// unreviewed intermediate merge rejection, trailing commit rejection, and merge=union detection.
import assert from "node:assert/strict";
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

import { runGit, spawnTextExec } from "../../core/entry.ts";
import {
  MergeChainVerificationError,
  mergeChain,
  mergeRequest,
  mergeReviewEndpoints,
  remergeEmpty,
  verifyMergeTree,
  verifyReviewMergeChain,
} from "./merge-chain.ts";
import type { Row } from "./projection.ts";
import { reviewGit } from "./refs.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-merge-chain-unit-")));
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

function makeSandbox(name: string, assetsText = "preferences:\n  review:\n    max_rounds: 3\n") {
  const home = join(TEMP, `sb-${name}`, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, ledger] = [join(cfg, "assets.yaml"), join(cfg, "ledger.jsonl")];
  writeFileSync(assets, assetsText);
  writeFileSync(ledger, "");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    LC_ALL: "C.UTF-8",
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-mc",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    AO_ALLOW_PYTHON: "0",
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

const readRows = (ledger: string): Row[] =>
  !existsSync(ledger)
    ? []
    : readFileSync(ledger, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as Row);

const appendRow = (ledger: string, row: Row): void => {
  const prev = existsSync(ledger) ? readFileSync(ledger, "utf8") : "";
  writeFileSync(ledger, `${prev}${JSON.stringify(row)}\n`);
};

function initBaseRepo(name: string) {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const keepEnv = Object.keys(GIT_ENV);
  const tryGit = (args: readonly string[]) =>
    runGit(spawnTextExec, args, { cwd, env: GIT_ENV, keepEnv });
  const exec = (args: readonly string[]) => {
    const res = tryGit(args);
    assert.equal(res.code, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  const commit = (files: Readonly<Record<string, string>>, msg: string) => {
    for (const [f, body] of Object.entries(files)) writeFileSync(join(cwd, f), body);
    exec(["add", "-A"]);
    exec(["commit", "-qm", msg]);
    return exec(["rev-parse", "HEAD"]);
  };
  exec(["init", "-q", "-b", "main", "--template="]);
  const base0 = commit(
    {
      "AGENTS.md": "## Orchestration\n- Repo-name: demo\n",
      "base.txt": "base-v0\n",
      "shared.txt": "line1\nline2\nline3\n",
    },
    "init",
  );
  const git = reviewGit(spawnTextExec, { cwd, env: GIT_ENV, keepEnv });
  return { cwd, exec, tryGit, commit, git, base0 };
}

function runRound(
  repo: ReturnType<typeof initBaseRepo>,
  sb: ReturnType<typeof makeSandbox>,
  ref: string,
  runId: string,
  base: string,
  head: string,
  extra: readonly string[] = [],
) {
  return runReviewRoundCommand(
    [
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
      "--implementer",
      "claude-opus-5-5",
      "--reviewer",
      "openai:gpt-6-3-astra@high",
      "--evidence",
      `ev-${runId}`,
      "--repo-dir",
      repo.cwd,
      "--ledger",
      sb.ledger,
      "--now",
      "2026-12-25T10:00:00Z",
      ...extra,
    ],
    { cwd: repo.cwd, env: sb.env, home: sb.home },
  );
}

void test("single clean base-merge records scope: merge-resolution natively under AO_ALLOW_PYTHON=0", () => {
  const repo = initBaseRepo("single-clean");
  repo.exec(["checkout", "-qb", "feat", repo.base0]);
  const oldHead = repo.commit({ "feat.txt": "feat-1\n" }, "feat-1");
  repo.exec(["checkout", "-q", "main"]);
  const newBase = repo.commit({ "base.txt": "base-v1\n" }, "main-1");
  repo.exec(["checkout", "-q", "feat"]);
  repo.exec(["merge", "--no-ff", "-qm", "merge main-1", newBase]);
  const mergeHead = repo.exec(["rev-parse", "HEAD"]);

  const sb = makeSandbox("single-clean");
  appendRow(sb.ledger, implReceipt("merge-s1", repo.base0, oldHead));
  const r1 = runRound(repo, sb, "merge-s1", "r1", repo.base0, oldHead);
  assert.equal(r1.status, "handled");
  assert.equal(r1.exitCode, 0, r1.stdout);

  appendRow(sb.ledger, implReceipt("merge-s1", newBase, mergeHead));
  const r2 = runRound(repo, sb, "merge-s1", "r2", newBase, mergeHead, [
    "--merge-from",
    `${repo.base0}..${oldHead}`,
  ]);
  assert.equal(r2.status, "handled", JSON.stringify(r2));
  assert.equal(r2.exitCode, 0, r2.stdout);
  assert.ok(
    r2.stdout.includes(
      `evidence: ${repo.base0}..${oldHead} -> ${newBase}..${mergeHead} (merge-resolution)`,
    ),
    r2.stdout,
  );
  const rounds = readRows(sb.ledger).filter((r) => r.event === "review-round");
  const last = rounds[1];
  assert.ok(last !== undefined);
  assert.deepEqual(
    [rounds.length, last.scope, last.old_base, last.old_head, last.charge_v1],
    [2, "merge-resolution", repo.base0, oldHead, 0],
  );
});

void test("chained automatic merge with leading commit + clean intermediate + final conflict rewrites old_head and verifies prefix", () => {
  const repo = initBaseRepo("chained-auto");
  repo.exec(["checkout", "-qb", "feat", repo.base0]);
  const oldHead = repo.commit({ "feat.txt": "feat-1\n" }, "feat-1");
  const leading = repo.commit({ "shared.txt": "feat-line1\nline2\nline3\n" }, "feat-leading");
  repo.exec(["checkout", "-q", "main"]);
  const base1 = repo.commit({ "base.txt": "base-v1\n" }, "main-1");
  const base2 = repo.commit({ "shared.txt": "main-line1\nline2\nline3\n" }, "main-2");

  repo.exec(["checkout", "-q", "feat"]);
  repo.exec(["merge", "--no-ff", "-qm", "merge main-1", base1]);
  const midMerge = repo.exec(["rev-parse", "HEAD"]);
  assert.notEqual(repo.tryGit(["merge", "--no-ff", "-m", "merge main-2", base2]).code, 0);
  writeFileSync(join(repo.cwd, "shared.txt"), "resolved-line1\nline2\nline3\n");
  repo.exec(["add", "shared.txt"]);
  repo.exec(["commit", "--no-edit"]);
  const finalMerge = repo.exec(["rev-parse", "HEAD"]);

  assert.deepEqual(
    mergeReviewEndpoints(repo.git, repo.cwd, [repo.base0, oldHead], [base2, finalMerge]),
    [
      [repo.base0, leading],
      [base2, finalMerge],
    ],
  );
  assert.equal(remergeEmpty(repo.git, repo.cwd, midMerge, GIT_ENV), true);
  assert.equal(remergeEmpty(repo.git, repo.cwd, finalMerge, GIT_ENV), false);
  assert.deepEqual(
    [
      ...verifyReviewMergeChain(
        repo.git,
        repo.cwd,
        [repo.base0, leading],
        [base2, finalMerge],
        {},
        null,
        GIT_ENV,
      ),
    ],
    [midMerge],
  );

  const sb = makeSandbox("chained-auto");
  appendRow(sb.ledger, implReceipt("merge-s2", repo.base0, leading));
  const rLead = runRound(repo, sb, "merge-s2", "r1", repo.base0, leading);
  assert.equal(rLead.status, "handled");
  assert.equal(rLead.exitCode, 0, rLead.stdout);

  appendRow(sb.ledger, implReceipt("merge-s2", base2, finalMerge));
  const rMerge = runRound(repo, sb, "merge-s2", "r2", base2, finalMerge, [
    "--merge-from",
    `${repo.base0}..${oldHead}`,
  ]);
  assert.equal(rMerge.status, "handled", JSON.stringify(rMerge));
  assert.equal(rMerge.exitCode, 0, rMerge.stdout);
  const rounds = readRows(sb.ledger).filter((r) => r.event === "review-round");
  const second = rounds[1];
  assert.ok(second !== undefined);
  assert.deepEqual(
    [rounds.length, second.scope, second.old_base, second.old_head],
    [2, "merge-resolution", repo.base0, leading],
  );
});

void test("chained merge with unreviewed non-automatic intermediate merge rejects with exact message", () => {
  const repo = initBaseRepo("unreviewed-mid");
  repo.exec(["checkout", "-qb", "feat", repo.base0]);
  const oldHead = repo.commit({ "shared.txt": "feat-line1\nline2\nline3\n" }, "feat-1");
  repo.exec(["checkout", "-q", "main"]);
  const base1 = repo.commit({ "shared.txt": "main-line1\nline2\nline3\n" }, "main-1");
  const base2 = repo.commit({ "base.txt": "base-v2\n" }, "main-2");

  repo.exec(["checkout", "-q", "feat"]);
  assert.notEqual(repo.tryGit(["merge", "--no-ff", "-m", "merge main-1", base1]).code, 0);
  writeFileSync(join(repo.cwd, "shared.txt"), "resolved-mid\nline2\nline3\n");
  repo.exec(["add", "shared.txt"]);
  repo.exec(["commit", "--no-edit"]);
  const midMerge = repo.exec(["rev-parse", "HEAD"]);
  repo.exec(["merge", "--no-ff", "-qm", "merge main-2", base2]);
  const finalMerge = repo.exec(["rev-parse", "HEAD"]);

  assert.throws(
    () =>
      verifyReviewMergeChain(
        repo.git,
        repo.cwd,
        [repo.base0, oldHead],
        [base2, finalMerge],
        {},
        null,
        GIT_ENV,
      ),
    (err: unknown) =>
      err instanceof Error &&
      err.message === `review merge resolution ${midMerge} before recording ${finalMerge}`,
  );

  const sb = makeSandbox("unreviewed-mid");
  appendRow(sb.ledger, implReceipt("merge-s3", repo.base0, oldHead));
  appendRow(sb.ledger, implReceipt("merge-s3", base2, finalMerge));
  assert.equal(runRound(repo, sb, "merge-s3", "r1", repo.base0, oldHead).status, "handled");
  const r2 = runRound(repo, sb, "merge-s3", "r2", base2, finalMerge, [
    "--merge-from",
    `${repo.base0}..${oldHead}`,
  ]);
  assert.equal(r2.status, "handled", JSON.stringify(r2));
  assert.equal(r2.exitCode, 1);
  assert.ok(
    r2.stdout.includes(
      `advisory: review merge resolution ${midMerge} before recording ${finalMerge}`,
    ),
    r2.stdout,
  );
  assert.ok(r2.stdout.includes(`action: review the full range ${base2}..${finalMerge}`), r2.stdout);
});

void test("trailing commit after merge rejects with review the merge and subsequent commits", () => {
  const repo = initBaseRepo("trailing");
  repo.exec(["checkout", "-qb", "feat", repo.base0]);
  const oldHead = repo.commit({ "feat.txt": "feat-1\n" }, "feat-1");
  repo.exec(["checkout", "-q", "main"]);
  const newBase = repo.commit({ "base.txt": "base-v1\n" }, "main-1");
  repo.exec(["checkout", "-q", "feat"]);
  repo.exec(["merge", "--no-ff", "-qm", "merge main-1", newBase]);
  const trailingHead = repo.commit({ "extra.txt": "trailing\n" }, "trailing");

  const req = mergeRequest(
    repo.git,
    repo.cwd,
    {
      repo: "demo",
      ref: "merge-s4",
      old_base: repo.base0,
      old_head: oldHead,
      base: newBase,
      head: trailingHead,
    },
    { ref: "merge-s4", repo_dir: repo.cwd },
  );
  assert.equal(typeof req, "string");
  assert.ok(String(req).startsWith("review the merge and subsequent commits with a full review:"));

  const sb = makeSandbox("trailing");
  appendRow(sb.ledger, implReceipt("merge-s4", repo.base0, oldHead));
  appendRow(sb.ledger, implReceipt("merge-s4", newBase, trailingHead));
  const r2 = runRound(repo, sb, "merge-s4", "r2", newBase, trailingHead, [
    "--merge-from",
    `${repo.base0}..${oldHead}`,
  ]);
  assert.equal(r2.status, "handled", JSON.stringify(r2));
  assert.equal(r2.exitCode, 1);
  assert.ok(
    r2.stdout.includes("action: review the merge and subsequent commits with a full review:"),
    r2.stdout,
  );
});

void test(".gitattributes merge=union conflict is caught by verifyMergeTree (* merge=text)", () => {
  const repo = initBaseRepo("merge-union");
  const unionBase = repo.commit(
    { ".gitattributes": "union.txt merge=union\n", "union.txt": "common\n" },
    "add union attr",
  );
  repo.exec(["checkout", "-qb", "feat", unionBase]);
  const oldHead = repo.commit({ "union.txt": "feat-edit\n" }, "feat-union");
  repo.exec(["checkout", "-q", "main"]);
  const newBase = repo.commit({ "union.txt": "main-edit\n" }, "main-union");
  repo.exec(["checkout", "-q", "feat"]);
  repo.exec(["merge", "--no-ff", "-qm", "union merge", newBase]);
  const unionMerge = repo.exec(["rev-parse", "HEAD"]);

  assert.throws(
    () => verifyMergeTree(repo.git, repo.cwd, unionMerge, GIT_ENV),
    (err: unknown) =>
      err instanceof Error &&
      err.message ===
        `merge-tree found conflicts between ${oldHead} and ${newBase} for merge ${unionMerge}`,
  );
  assert.throws(
    () => remergeEmpty(repo.git, repo.cwd, unionMerge, GIT_ENV),
    (err: unknown) =>
      err instanceof Error && err.message.includes("merge-tree found conflicts between"),
  );
  assert.throws(
    () =>
      verifyReviewMergeChain(
        repo.git,
        repo.cwd,
        [unionBase, oldHead],
        [newBase, unionMerge],
        { ref: "merge-s5", repo_dir: repo.cwd },
        { repo: "demo", ref: "merge-s5" },
        GIT_ENV,
      ),
    (err: unknown) =>
      err instanceof MergeChainVerificationError &&
      err.diagnostic.includes("merge-tree found conflicts between") &&
      err.message.includes(`review the full range ${newBase}..${unionMerge}`),
  );

  const sb = makeSandbox("merge-union");
  appendRow(sb.ledger, implReceipt("merge-s5", unionBase, oldHead));
  appendRow(sb.ledger, implReceipt("merge-s5", newBase, unionMerge));
  assert.equal(runRound(repo, sb, "merge-s5", "r1", unionBase, oldHead).status, "handled");
  const r2 = runRound(repo, sb, "merge-s5", "r2", newBase, unionMerge, [
    "--merge-from",
    `${unionBase}..${oldHead}`,
  ]);
  assert.equal(r2.status, "handled", JSON.stringify(r2));
  assert.equal(r2.exitCode, 1);
  assert.ok(r2.stdout.includes("advisory: merge-tree found conflicts between"), r2.stdout);
  assert.ok(
    r2.stdout.includes(`action: review the full range ${newBase}..${unionMerge}`),
    r2.stdout,
  );
});

void test("mergeChain rejects tampered merge tree, non-ancestor, and handles allowDivergent linear delta", () => {
  const repo = initBaseRepo("edge-cases");
  repo.exec(["checkout", "-qb", "feat", repo.base0]);
  const oldHead = repo.commit({ "feat.txt": "feat-1\n" }, "feat-1");
  repo.exec(["checkout", "-q", "main"]);
  const newBase = repo.commit({ "base.txt": "base-v1\n" }, "main-1");
  repo.exec(["checkout", "-qb", "rebased", newBase]);
  const rebasedHead = repo.commit({ "feat.txt": "feat-1\n" }, "rebased-feat");

  assert.deepEqual(
    mergeChain(repo.git, repo.cwd, [repo.base0, oldHead], [newBase, rebasedHead], {
      allowDivergent: true,
    }),
    { merges: [], trailing: false, leading: oldHead },
  );
  assert.throws(
    () =>
      mergeReviewEndpoints(repo.git, repo.cwd, [repo.base0, repo.base0], [newBase, rebasedHead]),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes("use two nonempty committed ranges for merge review"),
  );
  assert.throws(
    () => mergeReviewEndpoints(repo.git, repo.cwd, [repo.base0, oldHead], [newBase, rebasedHead]),
    (err: unknown) =>
      err instanceof Error && err.message.includes("expected a first-parent merge of base"),
  );
  const oldTree = repo.exec(["rev-parse", `${oldHead}^{tree}`]);
  const tampered = repo.exec([
    "commit-tree",
    oldTree,
    "-p",
    oldHead,
    "-p",
    newBase,
    "-m",
    "tampered",
  ]);
  assert.throws(
    () => verifyMergeTree(repo.git, repo.cwd, tampered, GIT_ENV),
    (err: unknown) => err instanceof Error && err.message.includes("does not match tree"),
  );
});
