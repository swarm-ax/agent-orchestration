// B7a P9a: Node Admission, Queue, Status, OneCall, Finish, Advice ports & reviewFix (#617).

import { assetsPath, parseAssets, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readRegularFile, existsSync, statSync } from "../../regular-file.ts";
import * as state from "../../state-store/entry.ts";
import { toplevel } from "../ledger/log-repo.ts";
import { Defer, deferralReason } from "../review/node-round-helpers.ts";
import { readPolicy } from "../selection/io.ts";
import { harnessAliases, optStr, orchCommand, type LandArgs } from "./entry.ts";
import * as f from "./forge/entry.ts";
import * as nf from "./node-forge.ts";

export const OWNER_LANGUAGE = pythonRegex(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`);
export const INVALID_RISK_PATH = pythonRegex(String.raw`^[/~]|[{},\\]|\s|\.\.|\*\*\*|:|\[\]|\]\(`);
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

const landingAssets = (o: nf.NodeLandingEnv, a: LandArgs): string =>
  optStr(a, "assets") ?? assetsPath(o.env, o.env["HOME"] ?? "");

const fromCwd = (o: nf.NodeLandingEnv, file: string): string =>
  file.startsWith("/") ? file : `${o.cwd}/${file}`;

export const nodeAdvicePorts = (o: nf.NodeLandingEnv): f.AdvicePorts => ({
  assetsFile: (a) => fromCwd(o, landingAssets(o, a)),
  assets: (a) => {
    const p = landingAssets(o, a);
    const res = parseAssets(existsSync(p) ? readRegularFile(p, "utf8") : "", p);
    if (!res.ok) throw new Defer("assets could not be parsed");
    return harnessAliases(res.assets, o.env, a["current_harness"]);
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
    nf.runWithGhRetry({ ...o }, (gh) =>
      f.githubClosingIssues(gh, t, h, br).map((s): f.PyJson => s),
    );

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
  landingState: (t, so) => nf.runWithGhRetry({ ...o }, (gh) => f.githubLandingState(gh, t, so)),
  closingIssues: f1ClosingIssues(o),
  reviewFix: landingReviewFix,
});

export function nodeQueuePorts(
  o: nf.NodeLandingEnv,
  a: LandArgs,
  d: f.DecidedAssets,
): f.QueuePorts {
  const git = nf.nodeLocalGit(o);
  const { files, context, out, repoDir } = io(o);
  return {
    files,
    locks: f.nodeLocks({ ...nf.nodeClock({ ...o }) }),
    context,
    out,
    forge: (op, cur, co) => nf.nodeForgeCall(o, a, op, cur, co),
    repoDir,
    isBaseInvariant: (c) => f.isBaseInvariant(git, c),
    verifyLiveRange: (dir, cur, live, c) =>
      f.verifyLiveRange(git, dir, cur, live, { ...c, useQueue: true, retry: f.LandingRetry }),
    validateEffect: f.effectGuard(a, d),
    ...(o.declared === undefined ? {} : { declared: o.declared }),
  };
}

export const nodeStatusPorts = (
  o: nf.NodeLandingEnv,
  a: LandArgs,
  closing: f.ClosingPorts,
  assetsFile = optStr(a, "assets") ?? assetsPath(o.env, o.env["HOME"] ?? ""),
): f.StatusPorts => {
  const advice = nodeAdvicePorts(o);
  const worktrees = adv(o);
  let assets = o.assets;
  const statusAssets = (): YamlMap | null => {
    if (assets !== undefined) return assets;
    let text: string;
    try {
      text = readRegularFile(assetsFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      assets = new Map();
      return assets;
    }
    const parsed = parseAssets(text, assetsFile);
    if (!parsed.ok) return null;
    assets = harnessAliases(parsed.assets, o.env, a["current_harness"]);
    return assets;
  };
  return {
    ...io(o),
    ...worktrees,
    landingAdvice: (args, head, plan) => {
      // Only a confirmed merge consumes the plan. The merge stands, so unlike Python's assets
      // error the caller's `adviceAfterMerge` turns this into the inspect hint.
      if (assets === undefined) throw new Defer("merged status needs readable assets");
      return worktrees.landingAdvice(args, head, plan);
    },
    advicePlan: (args) => {
      const decided = statusAssets();
      if (decided === null) return { text: "" };
      const file = fromCwd(o, assetsFile);
      return f.advicePlan({ ...advice, assets: () => decided, assetsFile: () => file }, args);
    },
    locks: f.nodeLocks({ ...nf.nodeClock({ ...o }) }),
    forge: (args, cur) => {
      const currentAssets = assets ?? new Map<string, YamlValue>();
      return nf.nodeForgeCall(Object.assign({}, o, { assets: currentAssets }), args, "status", cur);
    },
    hasForgeRepo: hasForgeRepo(o),
    closing,
  };
};

// GitHub reads another snapshot before enqueue. Check preferences again after
// any ledger reload, outside the reviews lock and before writing a pending marker.
// Merge-chain bookkeeping shares the ledger ports but has no forge effect.
function executionRecheck(a: LandArgs, d: f.DecidedAssets, rc?: f.RecheckPorts) {
  const guard = f.effectGuard(a, d);
  return (args: LandArgs, _ledger: string, deadline?: number) => {
    const stop = f.recheckLedger({ ...args }, rc, deadline);
    if (stop === null) guard(null);
    return stop;
  };
}

export function nodeOneCallPorts(
  o: nf.NodeLandingEnv,
  a: LandArgs,
  d: f.DecidedAssets,
  rc?: f.RecheckPorts,
  passed?: f.OneCallPorts["passed"],
): f.OneCallPorts {
  const clock = nf.nodeClock({ ...o });
  const {
    files,
    context,
    out,
    forge,
    repoDir,
    validateEffect,
    landingState,
    closingIssues,
    reviewFix,
  } = nodeAdmissionPorts(o, a, d);
  const { git, advicePlan, landingAdvice } = adv(o);
  return {
    files,
    context,
    out,
    forge,
    repoDir,
    validateEffect,
    landingState,
    locks: f.nodeLocks({ ...clock }),
    ...(o.declared === undefined ? {} : { declared: o.declared }),
    clock,
    git,
    recheck: executionRecheck(a, d, rc),
    ...(passed === undefined ? {} : { passed }),
    advicePlan,
    landingAdvice,
    closingIssues,
    reviewFix,
  };
}

export const nodeFinishPorts = (
  o: nf.NodeLandingEnv,
  a: LandArgs,
  d: f.DecidedAssets,
  rc?: f.RecheckPorts,
  closing?: f.ClosingPorts,
  passed?: f.OneCallPorts["passed"],
): f.FinishPorts => ({
  ...(closing ? { closing } : {}),
  ...adv(o),
  queue: nodeQueuePorts(o, a, d),
  oneCall: nodeOneCallPorts(o, a, d, rc, passed),
  closingIssues: f1ClosingIssues(o),
  recheck: executionRecheck(a, d, rc),
  queueGithub: f.queueWithGithub,
  queueExecutable: f.queueWithExecutable,
});

// S1b retention rules for S1a stores. Recheck the cursor inside the transaction.
function pruneLineageIfDue(store: state.StateStore, now: number): void {
  const day = 86_400_000;
  const due = () =>
    !store.db
      .prepare(
        "SELECT 1 FROM rollup_cursors WHERE stream_name='lineage_prune' AND updated_at_ms > ?",
      )
      .get(now - day);
  if (!due()) return;
  const cutoff = now - 90 * day;
  store.tx((db) => {
    if (!due()) return false;
    db.prepare(
      "DELETE FROM certified_blobs WHERE rowid IN (SELECT rowid FROM certified_blobs WHERE verified_head_sha LIKE '%!' AND created_at_ms < ? LIMIT 500)",
    ).run(now - 30 * day);
    db.prepare(
      "DELETE FROM certified_blobs WHERE rowid IN (SELECT rowid FROM certified_blobs WHERE created_at_ms < ? LIMIT 500)",
    ).run(cutoff);
    db.prepare(
      "DELETE FROM pr_lineage WHERE rowid IN (SELECT p.rowid FROM pr_lineage p WHERE p.updated_at_ms < ? AND NOT EXISTS (SELECT 1 FROM pr_lineage a WHERE a.repo=p.repo AND a.lineage_id=p.lineage_id AND a.updated_at_ms >= ?) LIMIT 500)",
    ).run(cutoff, cutoff);
    db.prepare(
      "INSERT INTO rollup_cursors(stream_name,last_seq,updated_at_ms) VALUES('lineage_prune',0,?) ON CONFLICT(stream_name) DO UPDATE SET updated_at_ms=excluded.updated_at_ms",
    ).run(now);
    return true;
  });
  if ((statSync(store.path + "-wal", { throwIfNoEntry: false })?.size ?? 0) > 4 * 1024 * 1024)
    store.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
}

export function nodeLineageWriter(
  o: nf.NodeLandingEnv,
  lp: string,
): f.MergedLineagePorts["writer"] {
  return () => {
    const path = state.resolveLineageStorePath({ env: o.env, cwd: o.cwd, ledgerPath: lp });
    const off = (reason: string) => ({ ok: false as const, reason, detail: "" });
    if (path.kind === "off") return off(path.reason);
    if (path.kind !== "path" || path.path.endsWith(".lock.sqlite"))
      return off("state-store-unavailable");
    const opened = state.openOrCreateLineageStore(path.path, { busyTimeoutMs: 750 });
    if (opened.kind !== "ok")
      return off(opened.reason === "unsafe-dir" ? "state-store-unavailable" : opened.reason);
    try {
      pruneLineageIfDue(opened.store, Date.now());
    } catch {
      // Retention is best-effort. The recorder owns the store and closes it after the write.
    }
    return { ok: true as const, store: opened.store };
  };
}
