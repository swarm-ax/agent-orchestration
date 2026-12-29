// Read-only review-round --brief, using the same admission and target projection as a round.
import { resolve } from "node:path";

import { pyRepr } from "../../core/entry.ts";
import { faithfulGit, gitFix, orchCommand } from "../landing/entry.ts";
import { handled, type CommandResult } from "../shared/result.ts";
import * as rev from "./entry.ts";
import { defer, isSet, named, nowIso, type Row } from "./node-round-helpers.ts";
import { expandUser } from "./report-text.ts";
import { preference } from "./round-adapters.ts";
import { admitRound, type Admission } from "./round-admission.ts";
import { briefChecks } from "./round-brief-checks.ts";

const OPTIONS = new Set([
  "brief",
  "ref",
  "repo",
  "repo_dir",
  "assets",
  "ledger",
  "base",
  "head",
  "now",
  "cmd",
]);
function suiteSetting(admission: Admission, target: rev.RoundTarget, local: boolean): boolean {
  const { root, assets } = admission;
  const checkout = local ? rev.projectOptions(root, false) : {};
  const fresh = local && target.reviewable === true;
  const policy = fresh ? target.policy : checkout;
  const roundAssets: rev.RoundAssets = { map: assets.map, text: assets.text, harness: null };
  const options = rev.reviewOptions(roundAssets, policy);
  if (fresh && options.post_cap_fix_review !== "once") rev.reviewOptions(roundAssets, checkout);
  const project = policy["Review-options"];
  const configured = rev.isMap(project) ? project.reviewer_runs_ci_suites : undefined;
  return (configured ?? preference(assets.map, "review.reviewer_runs_ci_suites")) === true;
}

function candidateTree(git: rev.Git, head: string): boolean {
  if (!rev.isCommitSha(head)) return false;
  const type = git(["cat-file", "-t", head]);
  return type.code === 0 && type.text === "tree\n";
}

function briefOutput(
  a: Row,
  checkout: { repo: string; repoDir: string; ref: string; git: rev.Git },
  rerun: boolean,
  ctx: Pick<rev.NodeRoundOptions, "cwd" | "env">,
): { code: number; lines: string[] } {
  const { repo, repoDir, ref, git } = checkout;
  const revision = named(a.head) ?? "HEAD";
  const base = named(a.base);
  const head = rev.reviewCommit(git, revision);
  const tree = head === undefined && candidateTree(git, revision.toLowerCase());
  const commit = tree && base !== "HEAD" ? rev.reviewCommit(git, base) : undefined;
  const retryBrief = (args: string[]) =>
    orchCommand(
      a,
      "review-round",
      ["--brief", "--ref", ref, ...args],
      ["repo", "repo_dir", "assets"],
    );
  if (tree && commit === undefined) {
    const retry = retryBrief(["--head", revision]);
    return { code: 1, lines: [`action: pass the merge base with ${retry} --base "$REVIEW_BASE"`] };
  }
  if (!tree && base !== undefined) {
    const label = rev.reviewCheckoutRef(git, ref);
    const retry = rev.reviewFixCommand(a, {
      repo,
      repoDir,
      ref: label,
      base: null,
      head: null,
      delta: null,
      rebase: null,
      resolves: [],
    });
    return {
      code: 1,
      lines: [`action: --brief cannot record a review for ${label}; run ${retry}`],
    };
  }
  if (head === undefined && !tree) {
    const retry = retryBrief([]);
    return {
      code: 1,
      lines: [
        `action: review head ${pyRepr(revision)} is unavailable; run ${retry} --head "$REVIEW_HEAD"`,
      ],
    };
  }
  const lines = [
    `review head: ${head ?? revision.toLowerCase()}`,
    `reviewer_runs_ci_suites: ${rerun}`,
    ...rev.reviewReportContract(),
  ];
  if (commit !== undefined) {
    const diff = gitFix(repoDir, [
      "--no-replace-objects",
      "diff",
      commit,
      revision.toLowerCase(),
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
      "--",
    ]);
    lines.push(
      `candidate review: ${diff}`,
      "action: include the full candidate diff and run the suites in VERIFICATION before committing",
    );
  } else {
    lines.push(...briefChecks(ctx, ref, head ?? revision));
  }
  return { code: 0, lines };
}

export function runReviewRoundBrief(
  a: Row,
  ctx: Pick<rev.NodeRoundOptions, "cwd" | "env">,
): CommandResult {
  if (Object.entries(a).some(([key, value]) => !OPTIONS.has(key) && (isSet(value) || value === "")))
    return defer("brief is not ported for these flags");
  const repoDir = named(a.repo_dir);
  const directory = expandUser(repoDir ?? ctx.cwd, ctx.env.HOME);
  if (a.repo_dir === "" || directory.split("/").includes(".."))
    return defer("brief checkout or head needs Python");
  const ref = named(a.ref);
  if (ref === undefined) return defer("brief ref requires Python");
  const admission = admitRound(a, ctx.cwd, ctx.env);
  const { root, assets } = admission;
  const finish = (code: number, lines: string[]) => {
    admission.verify();
    return handled(code, lines);
  };
  const hold = rev.compatibility(root, ctx.env);
  if (hold !== undefined) return finish(3, [`action: hold review-round; ${hold}`]);
  const lines: string[] = [];
  const ports = rev.nodeRoundPorts(a, { ...ctx, admission, print: (line) => lines.push(line) });
  let target: rev.RoundTarget | undefined;
  const read = () =>
    (target ??= rev.nodeTarget(
      a,
      root,
      roundAssets,
      ctx.env,
      (line) => lines.push(line),
      admission.git,
      repoDir === undefined ? root : directory,
    ));
  const roundAssets: rev.RoundAssets = { map: assets.map, text: assets.text, harness: null };
  const pre = rev.preLedger(a, {
    home: ports.home,
    isDir: (path) => ports.isDir(resolve(ctx.cwd, path)),
    defaultRepoDir: ports.defaultRepoDir,
    readAssets: () => undefined,
    skillHold: () => {
      const facts = read();
      return facts.skillHold ?? undefined;
    },
    logRepo: () => ports.logRepo(root, roundAssets),
    admissionHold: (repo) => admission.admissionHold(repo, (line) => lines.push(line)),
  });
  if (pre.kind === "exit") return finish(pre.rc, [...lines, ...pre.lines]);
  nowIso(a.now);
  const local =
    repoDir !== undefined ||
    named(a.repo) === undefined ||
    pre.repo === ports.checkoutRepo(root, roundAssets);
  const rerun = suiteSetting(admission, read(), local);
  const output = briefOutput(a, { ...pre, ref, git: faithfulGit(admission.git, root) }, rerun, ctx);
  return finish(output.code, [...lines, ...output.lines]);
}
