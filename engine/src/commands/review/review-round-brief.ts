// Read-only review-round --brief, using the same admission and target projection as a round.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  faithfulGit,
  gatherTarget,
  type Json,
  type Target,
  type TipPolicy,
} from "../landing/entry.ts";
import { handled, type CommandResult } from "../shared/result.ts";
import * as rev from "./entry.ts";
import { defer, isSet, named, nowIso, type Row } from "./node-round-helpers.ts";
import { expandUser } from "./report-text.ts";
import { preference, pythonRegex } from "./round-adapters.ts";
import { admitRound, type Admission } from "./round-admission.ts";

const OPTIONS = new Set([
  "brief",
  "ref",
  "repo",
  "repo_dir",
  "assets",
  "ledger",
  "head",
  "now",
  "cmd",
]);
const LOCAL = pythonRegex(String.raw`\A[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
const PLAIN_TIP = new Set([
  "Land",
  "Implement",
  "Review",
  "PR",
  "Evidence",
  "Verification",
  "Repo-name",
  "Skill-version",
]);

function tipPolicy({ root, git }: Admission, tip: string): TipPolicy {
  const loaded = rev.policyAtCommit(root, tip, git);
  if (loaded.errors.length > 0 || loaded.warnings.length > 0)
    return defer("target policy needs Python diagnostics");
  const parsed: Record<string, Json> = {};
  for (const [key, raw] of loaded.fields) {
    if (PLAIN_TIP.has(key)) continue;
    if (key !== "Review-options") return defer("target policy needs Python diagnostics");
    const options = rev.reviewOptionsField(raw);
    if (options === null) return defer("invalid target review options");
    parsed[key] = options as Record<string, Json>;
  }
  const skillHold = rev.policyCompatibility(loaded) ?? null;
  return {
    errors: [],
    warnings: [],
    invalidFields: [],
    skillHold,
    fields: Object.fromEntries(loaded.fields),
    parsed,
    sourceRel: loaded.source ?? null,
  };
}

function readTarget(a: Row, admission: Admission, root: string): Target {
  const unavailable = () => defer("brief target requires network or unported policy");
  const result = gatherTarget({
    a,
    root,
    git: admission.git,
    assets: admission.assets.map,
    state: null,
    snapshotTip: unavailable,
    ports: {
      lsRemote: unavailable,
      forgeRemotes: unavailable,
      readState: unavailable,
      tipPolicy: (tip) => tipPolicy(admission, tip),
    },
  });
  if (result.kind === "unreadable" || result.error !== "" || result.rangeError !== "")
    return unavailable();
  return result;
}

function suiteSetting(admission: Admission, target: Target, local: boolean): boolean {
  const { root, assets } = admission;
  const checkout = local ? rev.projectOptions(root, false) : {};
  const fresh = local && target.fresh;
  const policy = fresh ? target.policy : checkout;
  const options = rev.reviewOptions(assets, policy);
  if (fresh && options.post_cap_fix_review !== "once") rev.reviewOptions(assets, checkout);
  const project = policy["Review-options"];
  const configured = rev.isMap(project) ? project.reviewer_runs_ci_suites : undefined;
  return (configured ?? preference(assets.map, "review.reviewer_runs_ci_suites")) === true;
}

export function runReviewRoundBrief(
  a: Row,
  ctx: Pick<rev.NodeRoundOptions, "cwd" | "env">,
): CommandResult {
  if (Object.entries(a).some(([key, value]) => !OPTIONS.has(key) && (isSet(value) || value === "")))
    return defer("brief is not ported for these flags");
  const repoDir = named(a.repo_dir);
  const directory = expandUser(repoDir ?? ctx.cwd, ctx.env.HOME);
  if (a.repo_dir === "" || directory.split("/").includes("..") || a.head === "")
    return defer("brief checkout or head needs Python");
  // Simple local labels cannot name a forge item. The admission reader verifies their identity.
  const ref = named(a.ref);
  if (ref === undefined || !LOCAL.test(ref)) return defer("brief ref requires Python");
  const admission = admitRound(a, ctx.cwd, ctx.env);
  const { root, assets } = admission;
  // The committed policy reader uses root-relative Git pathspecs.
  if (!existsSync(join(root, ".git"))) return defer("brief needs the checkout root");
  const finish = (code: number, lines: string[]) => {
    admission.verify();
    return handled(code, lines);
  };
  const hold = rev.compatibility(root, ctx.env);
  if (hold !== undefined) return finish(3, [`action: hold review-round; ${hold}`]);
  const lines: string[] = [];
  const ports = rev.nodeRoundPorts(a, { ...ctx, admission, print: (line) => lines.push(line) });
  let target: Target | undefined;
  const read = () =>
    (target ??= readTarget(a, admission, repoDir === undefined ? root : directory));
  const pre = rev.preLedger(a, {
    home: ports.home,
    isDir: (path) => ports.isDir(resolve(ctx.cwd, path)),
    defaultRepoDir: ports.defaultRepoDir,
    readAssets: () => undefined,
    skillHold: () => {
      const facts = read();
      lines.push(...facts.warnings.map((warning) => `warning: ${warning}`));
      return facts.skillHold ?? undefined;
    },
    logRepo: () => ports.logRepo(root, assets),
    admissionHold: (repo) => admission.admissionHold(repo),
  });
  if (pre.kind === "exit") return finish(pre.rc, [...lines, ...pre.lines]);
  nowIso(a.now);
  const local =
    repoDir !== undefined ||
    named(a.repo) === undefined ||
    pre.repo === ports.checkoutRepo(root, assets);
  const rerun = suiteSetting(admission, read(), local);
  const head = rev.reviewCommit(faithfulGit(admission.git, root), named(a.head) ?? "HEAD");
  if (head === undefined) return defer("brief head is unavailable");
  return finish(0, [
    ...lines,
    `review head: ${head}`,
    `reviewer_runs_ci_suites: ${rerun}`,
    ...rev.reviewReportContract(),
    `advisory: CI read unavailable (non-GitHub PR ref ${ref})`,
    "action: have the reviewer run the suites in VERIFICATION; include the reviewed head in the brief",
  ]);
}
