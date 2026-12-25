// B7a P9a: Node Admission, Queue, Status, OneCall, Finish, Advice ports & reviewFix (#617).
import { existsSync, readFileSync } from "node:fs";

import { assetsPath, parseAssets } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { toplevel } from "../ledger/log-repo.ts";
import { Defer } from "../review/report-text.ts";
import { readPolicy } from "../selection/io.ts";
import { deferralReason } from "../shared/result.ts";
import { optStr, orchCommand, type LandArgs } from "./entry.ts";
import * as f from "./forge/entry.ts";
import * as nf from "./node-forge.ts";

const URL_KEY = pythonRegex(String.raw`\Ahttps?:-`, "i");
const FIX_TAIL =
  ' --from-report "$REVIEW_REPORT_FILE" --run-id "$REVIEW_RUN_ID"' +
  ' --evidence "$REVIEW_EVIDENCE" --reviewer "$REVIEWER" --implementer "$IMPLEMENTER"';

const wrapDefer = <T>(work: () => T): T => {
  try {
    return work();
  } catch (e) {
    const why = e instanceof Defer ? undefined : deferralReason(e);
    if (why !== undefined) throw new Defer(why);
    throw e;
  }
};
const txt = (v: unknown, w: string): string => {
  if (typeof v !== "string") throw new Defer(`${w} is not text`);
  return v;
};
const ok = (v: unknown): boolean => v !== undefined && v !== null && v !== false && v !== "";
const decl = (o: nf.NodeLandingEnv) => (o.declared !== undefined ? { declared: o.declared } : {});

export const defaultRepoDir = (dir: string, env: nf.Env, cwd: string = process.cwd()): string => {
  const base = cwd.startsWith("/") ? cwd : f.pyJoin(process.cwd(), cwd);
  const abs = f.pyNormpath(f.pyJoin(base, f.expandUser(dir, env)));
  return wrapDefer(() => toplevel({ cwd: abs, env }) ?? abs);
};

export function landingReviewFix(
  a: LandArgs,
  dir: string,
  repo: unknown,
  ref: unknown,
  base: unknown,
  head: unknown,
): string {
  const rt = txt(ref, "fix ref");
  if (URL_KEY.test(rt)) throw new Defer("URL ledger key requires Python _input_ref");
  const args = [
    "--repo-dir",
    dir,
    ...(ok(repo) ? ["--repo", txt(repo, "fix repo")] : []),
    "--ref",
    rt,
  ];
  if (ok(base)) args.push("--base", txt(base, "fix base"));
  if (ok(head)) args.push("--head", txt(head, "fix head"));
  const b = ok(base) ? "" : ' --base "$REVIEW_BASE"';
  const h = ok(head) ? "" : ' --head "$REVIEW_HEAD"';
  return orchCommand(a, "review-round", args, ["assets", "catalog", "ledger"]) + b + h + FIX_TAIL;
}

export const nodeAdvicePorts = (o: nf.NodeLandingEnv): f.AdvicePorts => ({
  assets: (a) => {
    const p = optStr(a, "assets") ?? assetsPath(o.env, o.env["HOME"] ?? "");
    const res = parseAssets(existsSync(p) ? readFileSync(p, "utf8") : "", p);
    if (!res.ok) throw new Defer("assets could not be parsed");
    return res.assets;
  },
  policy: (dir) => wrapDefer(() => readPolicy(dir, () => [], false)),
  repoDir: (dir) => defaultRepoDir(dir, o.env, o.cwd),
});

export const hasForgeRepo =
  (o: nf.NodeLandingEnv) =>
  (root: string, repo: string): boolean => {
    const git = f.localGit(nf.nodeLocalGit(o), root);
    const r = git(["remote"]);
    return (
      r.code === 0 &&
      f.checkoutForgeRemotes(git, repo, r.stdout.split("\n").filter(Boolean)).length > 0
    );
  };

export const f1ClosingIssues =
  (o: nf.NodeLandingEnv) =>
  (t: string, h: f.PyJson, br: f.PyJson): readonly f.PyJson[] =>
    nf.runWithGhRetry(o, (gh) => f.githubClosingIssues(gh, t, h, br));

const io = (o: nf.NodeLandingEnv) => ({
  files: f.nodeStateFiles(o.cwd),
  context: { env: o.env, cwd: o.cwd },
  out: o.out,
  repoDir: (d: string) => defaultRepoDir(d, o.env, o.cwd),
});

const adv = (o: nf.NodeLandingEnv) => {
  const [git, ap] = [nf.nodeLocalGit(o), nodeAdvicePorts(o)];
  return {
    git,
    advicePlan: (a: LandArgs) => f.advicePlan(ap, a),
    landingAdvice: (a: LandArgs, h: string, p: f.AdvicePlan) => f.landingAdvice(git, p, a, h),
  };
};

export const nodeAdmissionPorts = (
  o: nf.NodeLandingEnv,
  a: LandArgs,
  d: f.DecidedAssets,
): f.AdmissionPorts => ({
  ...io(o),
  forge: (args, op, cur, co) => nf.nodeForgeCall(o, args, op, cur, co),
  validateEffect: f.effectGuard(a, d),
  landingState: (t, so) => nf.runWithGhRetry(o, (gh) => f.githubLandingState(gh, t, so)),
  closingIssues: f1ClosingIssues(o),
  reviewFix: landingReviewFix,
});

export function nodeQueuePorts(
  o: nf.NodeLandingEnv,
  a: LandArgs,
  d: f.DecidedAssets,
): f.QueuePorts {
  const git = nf.nodeLocalGit(o);
  return {
    ...io(o),
    ...decl(o),
    locks: f.nodeLocks(nf.nodeClock(o)),
    forge: (op, cur, co) => nf.nodeForgeCall(o, a, op, cur, co),
    isBaseInvariant: (c) => f.isBaseInvariant(git, c),
    verifyLiveRange: (dir, cur, live, c) =>
      f.verifyLiveRange(git, dir, cur, live, { ...c, useQueue: true, retry: f.LandingRetry }),
    validateEffect: f.effectGuard(a, d),
  };
}

export const nodeStatusPorts = (
  o: nf.NodeLandingEnv,
  _a: LandArgs,
  closing: f.ClosingPorts,
): f.StatusPorts => ({
  ...io(o),
  ...adv(o),
  locks: f.nodeLocks(nf.nodeClock(o)),
  forge: (args, cur) => nf.nodeForgeCall(o, args, "status", cur),
  hasForgeRepo: hasForgeRepo(o),
  closing,
});

export function nodeOneCallPorts(
  o: nf.NodeLandingEnv,
  a: LandArgs,
  d: f.DecidedAssets,
  rc?: f.RecheckPorts,
): f.OneCallPorts {
  const clock = nf.nodeClock(o);
  return {
    ...nodeAdmissionPorts(o, a, d),
    ...adv(o),
    ...decl(o),
    locks: f.nodeLocks(clock),
    clock,
    recheck: (args, _l, dl) => f.recheckLedger({ ...args }, rc, dl),
  };
}

export const nodeFinishPorts = (
  o: nf.NodeLandingEnv,
  a: LandArgs,
  d: f.DecidedAssets,
  rc?: f.RecheckPorts,
): f.FinishPorts => ({
  ...adv(o),
  queue: nodeQueuePorts(o, a, d),
  oneCall: nodeOneCallPorts(o, a, d, rc),
  closingIssues: f1ClosingIssues(o),
  recheck: (args) => f.recheckLedger({ ...args }, rc),
  queueGithub: f.queueWithGithub,
  queueExecutable: f.queueWithExecutable,
});
