// B7a P9b: Node ReadJson, missingTarget, TargetReader, PreflightFacts, PolicyFacts (#617).

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { assetsPath, loadAssets, type YamlMap } from "../../core/entry.ts";
import { readRegularFile } from "../../regular-file.ts";
import * as rev from "../review/entry.ts";
import { nowIso, stampToNow } from "../review/node-round-helpers.ts";
import * as p9a from "./entry-p9a.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";
import { defaultClosing, readLedger } from "./node-reviews.ts";
import {
  defaultTipCatalog,
  nodeCheckoutGit,
  nodeReadJson,
  nodeTargetReader,
  readTip,
  repoOf,
  tipFamilies,
  tipFields,
  type TipCatalog,
} from "./node-target.ts";
type Env = p9a.NodeLandingEnv;
// Python queue and merge receipts have no lineage side effect in daemon-free runs.
export function receiptClosing(
  o: Env,
  ledger: string,
  repo: string,
  explicit = false,
): f.ClosingPorts {
  const closing = defaultClosing(o, ledger, repo, explicit);
  if (o.env["AO_NO_DAEMON"] !== "1") return closing;
  return { disabled: true, reviewRows: closing.reviewRows, recorder: closing.recorder };
}

type Emit = (l: string) => void;
export function missingTarget(o: Env, root: string, a: ld.LandArgs): string {
  const [num, git, repos] = [rev.capRefKey(a["ref"]), nodeCheckoutGit(o, root), new Set<string>()];
  const tail = typeof num === "string" && num.startsWith("PR-") ? num.slice(3) : "";
  if (tail.length > 0 && Array.from(tail).every((c) => c >= "0" && c <= "9"))
    for (const r of git(["remote"]).text.replaceAll("\r\n", "\n").split("\n").filter(Boolean)) {
      const u = git(["remote", "get-url", "--", r]);
      const rp = u.code === 0 ? f.landingRemoteRepo(u.text.trim()) : null;
      if (rp !== null) repos.add(rp);
    }
  const fb = ["git", "-C", root, "remote", "-v"].map(shellQuote).join(" ");
  return repos.size === 1 ? ld.landCheckCommand(a, ["--target", `${[...repos][0]}#${tail}`]) : fb;
}

export type NodePreflightFactsOptions = Record<"repoDir" | "ledgerPath", string> & {
  assets: YamlMap;
  emit: Emit;
  full?: boolean;
  catalog?: TipCatalog;
  decidedAssets?: f.DecidedAssets;
  closing?: f.ClosingPorts;
  onPrepared?: (pf: f.LandingPreflight) => void;
};

export function nodePreflightFacts(o: Env, opts: NodePreflightFactsOptions): ld.PreflightFacts {
  const { repoDir: d, assets: as, emit: out, ledgerPath: lp } = opts;
  const [files, clock, git] = [
    f.nodeStateFiles(o.cwd),
    p9a.nodeClock({ ...o }),
    nodeCheckoutGit(o, d),
  ];
  const [dec, env] = [opts.decidedAssets ?? { decided: "", read: () => "" }, o.env];
  const ci: f.CiPorts = {
    files,
    locks: f.nodeLocks({ ...clock }),
    env,
    full: opts.full === true,
    out,
  };
  const prepGit: f.PreparePorts = { ...p9a.nodeLocalGit(o), observePreflight: () => undefined };
  const range = (a: ld.LandArgs): f.RangeReadPorts => {
    const [adm, dl] = [p9a.nodeAdmissionPorts(o, a, dec), a["_wait_checks_deadline"]];
    const ad = { raw: a, ledgerRealpath: files.realpath(lp) };
    const opt = { deadline: typeof dl === "number" ? dl : undefined };
    return {
      read: (x) => {
        const raw = p9a.nodeForgeCall(o, x, "read", null, opt) as f.PyObject;
        if (ld.optStr(a, "plan_ref") !== undefined) ld.requirePlanProof(a, raw, git);
        return raw;
      },
      hasForgeRepo: p9a.hasForgeRepo(o),
      oneCallState: (x) => {
        const [h, b, is] = f.githubOneCallState(adm, x, ad, opt);
        return [h, b, Array.isArray(is) ? is.map((s: string): f.PyJson => s) : []];
      },
      adapterAdmission: (x, c) => f.adapterAdmission(adm, x, ad, c, opt),
      closingIssues: p9a.f1ClosingIssues(o),
    };
  };
  const families = () => tipFamilies(opts.catalog ?? defaultTipCatalog(o));
  const sel = () => tipFields(rev.selectedPolicy(d, true, { ...env })[1], families);
  const st = (a: ld.LandArgs) =>
    p9a.nodeStatusPorts(o, a, opts.closing ?? receiptClosing(o, lp, d));
  return {
    target: nodeTargetReader(o, d, as, out, families),
    reconcileMergedReceipt: (a) => f.reconcileMergedGithubReceipt(st(a), a, d),
    prepare: (a, once, saved) => {
      const r = f.preparedLanding({ range: range(a), git: prepGit, repoDir: d }, a, once, saved);
      opts.onPrepared?.(r.preflight);
      return { a: r.a, prepared: r.prepared };
    },
    reportForgeCi: (s) => f.reportRangeCi(ci, lp, s),
    missingTarget: (a) => missingTarget(o, d, a),
    realpath: (p) => files.realpath(f.expandUser(p, env)),
    checkoutCompatibility: () => ({ warnings: [], hold: rev.compatibility(d, { ...env }) ?? null }),
    reviewOptions: (p) => rev.reviewOptions({ map: as, text: "" }, p) as ld.JsonObject,
    identityPolicy: (t) => (t === null ? sel() : readTip(d, t, git, false, families))?.parsed ?? {},
  };
}

export type NodePolicyFactsOptions = Record<"repoDir" | "ledgerPath", string> &
  Record<"assets" | "rawAssets", YamlMap> & {
    a: ld.LandArgs;
    /** The arguments an admission hold replays, when they differ from `a`. */
    admissionArgs?: ld.LandArgs | undefined;
    targetPolicy: ld.JsonObject;
    entries?: () => readonly rev.Entry[];
  };

export const logRepo = (o: Env, cwd: string, aliases: ld.Aliases): string =>
  repoOf("", { cwd, env: o.env }, (n) => ld.aliasRepo(n, aliases) ?? n);

export function nodePolicyFacts(o: Env, opts: NodePolicyFactsOptions): ld.PolicyFacts {
  const { a, repoDir: d, assets: as, targetPolicy: tp, ledgerPath: lp } = opts;
  const git = nodeCheckoutGit(o, d);
  return {
    router: p9a.minimalIdentityRouter(as, null, () =>
      p9a.unnamedAdmission(
        opts.admissionArgs ?? a,
        opts.entries?.() ?? readLedger(lp),
        rev.reviewOptions({ map: as, text: "" }, tp).max_rounds,
        () => rev.projectRepoName(d),
      ),
    ),
    now: () => stampToNow(nowIso(a["now"])),
    projectRepoName: () => rev.projectRepoName(d) ?? null,
    isWorkTree: () => git(["rev-parse", "--is-inside-work-tree"]).text.trim() === "true",
    logRepo: (al) => logRepo(o, d, al),
    checkoutIdentity: (baseTip, aliases) => {
      const ci = rev.checkoutIdentity(d, { baseTip, aliases, includeInferred: true }, git);
      return { names: [...ci.names], inferred: [...ci.inferred] };
    },
    ledgerRepos: (ref, strict) => {
      const names = new Set<string>();
      try {
        rev.refRows(lp, ref, names, d, { strict, git });
        return [...names];
      } catch (e) {
        if (e instanceof rev.LedgerAccessError || e instanceof f.PyOSError) return null;
        throw e;
      }
    },
    reviewOptions: (k) =>
      rev.reviewOptions({ map: k ? new Map() : as, text: "" }, k ? {} : tp) as ld.JsonObject,
    legacyItemRefs: ld.legacyItemRefs,
    highRisk: () => ld.landingHighRisk(a, git, tp),
  };
}

export { p9a };
export { nodeCheckoutGit, nodeReadJson, nodeTargetReader };

export { admissionReader, replayObjects } from "./admission-io.ts";

/** The assets file as the caller's harness reads its provider aliases; the text stays as read. */
export const seen = <T extends { readonly map: YamlMap }>(
  file: T,
  env: Parameters<typeof ld.harnessAliases>[1],
): T => ({ ...file, map: ld.harnessAliases(file.map, env) });

// Legacy association holds inspect harness overlays first.
export function checkGlobalPools(assets: YamlMap, available?: string): void {
  const providers = assets.get("providers");
  // orch_harness._pool_rows exposes aliases only from a list of provider mappings.
  if (!Array.isArray(providers)) return;
  const view = ld.checkedView(new Map([["providers", providers]]));
  // Resolve only the offered names, before taking the reviews lock.
  for (const pair of ld.discovery({ available }) ?? []) view.shared(pair);
}

export function landingPaths(
  o: Env,
  files: ReturnType<typeof f.nodeStateFiles>,
): {
  exp: (path: string) => string;
  apOf: (a: ld.LandArgs) => string;
  ledgerOf: (a: ld.LandArgs) => string;
  lockPath: (ledger: string) => string;
} {
  const exp = (p: string) => f.pyJoin(o.cwd, f.expandUser(p, o.env));
  const apOf = (a: ld.LandArgs) =>
    exp(ld.optStr(a, "assets") ?? assetsPath(o.env, o.env["HOME"] ?? ""));
  const ledgerOf = (a: ld.LandArgs) =>
    exp(ld.optStr(a, "ledger") ?? f.pyJoin(f.pySplit(files.abspath(apOf(a)))[0], "ledger.jsonl"));
  const lockPath = (p: string) => f.reviewsLockPath(files.realpath(p));
  return { exp, apOf, ledgerOf, lockPath };
}

type OffersError = { status: "handled"; exitCode: number; stdout: string; stderr: string };
export function offersAssetsError(a: ld.LandArgs, o: Env): OffersError | undefined {
  if (ld.optStr(a, "available") === undefined) return undefined;
  const path = ld.optStr(a, "assets") ?? assetsPath(o.env, o.env["HOME"] ?? "");
  const file = f.pyJoin(o.cwd, path);
  const failure = (stdout: string): OffersError => ({
    status: "handled",
    exitCode: 1,
    stdout,
    stderr: "",
  });
  const loaded = loadAssets(path, () => {
    try {
      return readRegularFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
  });
  if (loaded.ok) return undefined;
  if (loaded.reason === "unreadable") return failure(`action: ${loaded.message}\n`);
  return failure(`error: ${loaded.message}\nerror: 1 problem(s); action: fix ${path} and rerun\n`);
}
