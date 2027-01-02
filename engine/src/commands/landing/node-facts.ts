// B7a P9b: Node ReadJson, missingTarget, TargetReader, PreflightFacts, PolicyFacts (#617).

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { assetsPath, loadAssets, type YamlMap } from "../../core/entry.ts";
import { readRegularFile } from "../../regular-file.ts";
import * as rev from "../review/entry.ts";
import { defer, nowIso, stampToNow } from "../review/node-round-helpers.ts";
import * as p9a from "./entry-p9a.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";
import {
  defaultClosing,
  readLedger,
  planRefusal,
  watchRef,
  type PlanSession,
} from "./node-reviews.ts";
import {
  checkoutDiagnostics,
  nodeCheckoutGit,
  nodeReadJson,
  nodeTargetReader,
  readTip,
  repoOf,
  tipFields,
} from "./node-target.ts";
type Env = p9a.NodeLandingEnv;
// Python queue and merge receipts have no lineage side effect in daemon-free runs.
export function receiptClosing(o: Env, ledger: string, repo: string): f.ClosingPorts {
  const closing = defaultClosing(o, ledger, repo);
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
  decidedAssets?: f.DecidedAssets;
  closing?: f.ClosingPorts;
  onPrepared?: (pf: f.LandingPreflight) => void;
  plan?: PlanSession | undefined;
  unsavedCi?: f.UnsavedCi | undefined;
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
    unsaved: opts.unsavedCi,
  };
  const prepGit = p9a.nodeLocalGit(o);
  const range = (a: ld.LandArgs): f.RangeReadPorts => {
    const [adm, dl] = [p9a.nodeAdmissionPorts(o, a, dec), a["_wait_checks_deadline"]];
    const ad = { raw: a, ledgerRealpath: files.realpath(lp) };
    const likely = () => p9a.likelyRange(a, files, () => readLedger(lp));
    const opt = { deadline: typeof dl === "number" ? dl : undefined, likely };
    const ports: f.RangeReadPorts = {
      read: (x) => {
        const raw = p9a.nodeForgeCall(o, x, "read", null, opt) as f.PyObject;
        if (ld.optStr(a, "plan_ref") !== undefined) {
          if (ld.normalizeCanonicalTarget(a["target"])?.canonical !== a["target"])
            defer("plan transfer target");
          ld.requirePlanProof(a, raw, git, f.landingRemoteRepo);
        }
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
    return p9a.foreseen(ports, likely);
  };
  const sel = () => tipFields(rev.selectedPolicy(d, true, { ...env })[1]);
  const st = (a: ld.LandArgs) =>
    p9a.nodeStatusPorts(o, a, opts.closing ?? receiptClosing(o, lp, d));
  return {
    target: nodeTargetReader(o, d, as, out),
    reconcileMergedReceipt: (a) =>
      p9a.orLikely(
        () => f.reconcileMergedGithubReceipt(st(a), a, d),
        () => null,
      ),
    prepare: (a, once, saved) => {
      const local: f.PreparePorts = {
        ...prepGit,
        observePreflight: () => undefined,
        exec: (req) => {
          if (ld.named(a, "plan_ref") && req.args.includes("--no-write-fetch-head"))
            defer("plan transfer fetch");
          return prepGit.exec(req);
        },
      };
      const r = f.preparedLanding({ range: range(a), git: local, repoDir: d }, a, once, saved);
      if (opts.plan) {
        const original = { ...a };
        // `requirePlanProof` has checked the branch name and that `origin` is the only remote.
        const branch = r.preflight.current.get("base_ref");
        if (typeof branch !== "string") return defer("plan transfer live branch");
        const unchanged = watchRef(git, d, "refs/remotes/origin/" + branch);
        opts.plan.watch(files.realpath(lp), () => {
          let same = false;
          try {
            const live = f.readLandingRange(range(original), { ...original }, d, false);
            same = f.sameItem(live.current, r.preflight.current);
          } catch {
            // An unreadable live range cannot confirm the decision.
          }
          return same ? unchanged : defer(ld.INPUTS_CHANGED);
        });
      }
      opts.onPrepared?.(r.preflight);
      return { a: r.a, prepared: r.prepared };
    },
    reportForgeCi: (s) => f.reportRangeCi(ci, lp, s),
    missingTarget: (a) => missingTarget(o, d, a),
    realpath: (p) => files.realpath(f.expandUser(p, env)),
    checkoutCompatibility: () => checkoutDiagnostics(d, env),
    reviewOptions: (p) => rev.reviewOptions({ map: as, text: "" }, p) as ld.JsonObject,
    identityPolicy: (t) => (t === null ? sel() : readTip(d, t, git, false))?.parsed ?? {},
  };
}

export type NodePolicyFactsOptions = Record<"repoDir" | "ledgerPath", string> &
  Record<"assets" | "rawAssets", YamlMap> & {
    a: ld.LandArgs;
    replay: ld.LandArgs;
    targetPolicy: ld.JsonObject;
    entries?: () => readonly rev.Entry[];
  };

export const logRepo = (o: Env, cwd: string, aliases: ld.Aliases): string | null =>
  repoOf("", { cwd, env: o.env }, aliases) ?? null;

type PlanFacts = Pick<NodePolicyFactsOptions, "a" | "repoDir" | "assets" | "ledgerPath">;
/** What `planRefusal` reads besides the ledger. */
export function planContext(
  o: Env,
  { a, repoDir, assets, ledgerPath: ledger }: PlanFacts,
): Parameters<typeof planRefusal>[3] {
  const catalog =
    ld.optStr(a, "catalog") ??
    f.pyJoin(f.pySplit(rev.catalogFile(undefined, o.env))[0], "scripts/../catalog.yaml");
  const observed = a["_observed_range"];
  const found: unknown = observed instanceof Map ? observed.get("linked_issues") : null;
  // `requirePlanProof` has already refused an executable adapter that names linked issues.
  const links = a["adapter"] === "github" ? found : (found ?? []);
  const git = nodeCheckoutGit(o, repoDir);
  return { git, aliases: ld.repoAliases(assets), repoDir, ledger, catalog, links };
}

export function nodePolicyFacts(o: Env, opts: NodePolicyFactsOptions): ld.PolicyFacts {
  const { a, repoDir: d, assets: as, targetPolicy: tp, ledgerPath: lp } = opts;
  const git = nodeCheckoutGit(o, d);
  let router = p9a.minimalIdentityRouter(as, null, () =>
    p9a.unnamedAdmission(
      a["plan"] === true ? opts.replay : a,
      opts.entries?.() ?? readLedger(lp),
      rev.reviewOptions({ map: as, text: "" }, tp).max_rounds,
      () => rev.projectRepoName(d),
      {
        replay: opts.replay,
        hasForgeRemote: () => f.hasSimpleFetchEndpoint(git),
        catalog:
          ld.optStr(a, "catalog") ??
          f.pyJoin(f.pySplit(rev.catalogFile(undefined))[0], "scripts/../catalog.yaml"),
        ledgerPath: lp,
      },
    ),
  );
  if (ld.named(a, "plan_ref") && a["adapter"] === "github") {
    const ctx = planContext(o, { a, repoDir: d, assets: as, ledgerPath: lp });
    const original = router;
    router = {
      admissionHold: (repo) => {
        const decision = planRefusal(a, repo, opts.entries?.() ?? readLedger(lp), ctx);
        if (decision !== null && typeof decision !== "string")
          return defer("plan transfer requires bound reviews");
        return decision;
      },
      bundle: () => original.bundle(),
    };
  }
  return {
    router,
    now: () => stampToNow(nowIso(a["now"])),
    checkoutRef: (ref) => rev.reviewCheckoutRef(git, ref),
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
export { receiptProbe, checkReceiptDeadline } from "./node-target.ts";
export { nodeCheckoutGit, nodeReadJson, nodeTargetReader };

export { admissionReader, replayObjects } from "./admission-io.ts";
export { rangeSnapshot } from "./range-snapshot.ts";

/** The assets file as the caller's harness reads its provider aliases; the text stays as read. */
export const seen = <T extends { readonly map: YamlMap }>(
  file: T,
  env: Parameters<typeof ld.harnessAliases>[1],
): T => ({ ...file, map: ld.harnessAliases(file.map, env) });

// Legacy association holds inspect harness overlays first.
export function checkGlobalPools(assets: YamlMap, available?: string): void {
  ld.requireTextAssets(assets);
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

/** A manual override must not hide a local project's findings. Mirror format_foreign_land_hold. */
export function foreignHistory(
  a: ld.LandArgs,
  pre: { repoDir: string; ledgerPath: string; assets: YamlMap; policy: ld.JsonObject },
  expected: string | null,
  rows: readonly rev.Entry[],
  emit: (line: string) => void,
): number | undefined {
  const ref = ld.optStr(a, "ref");
  if (ref === undefined || expected === null || ld.usesLandingForge(a)) return undefined;
  const aliases = ld.repoAliases(pre.assets);
  const conflicts = rows.filter(
    ([, row]) =>
      row.get("component") !== "skill:agent-orchestration" &&
      row.get("ref") === ref &&
      !["usage", "gate", "quota-sample"].some((event) => event === row.get("event")),
  );
  if (conflicts.length === 0) return undefined;
  // Deduplication, controlling decisions and spend at the limit require the full count view.
  const limit = rev.reviewOptions({ map: pre.assets, text: "" }, pre.policy).max_rounds;
  const only = conflicts[0]?.[1];
  if (
    conflicts.length !== 1 ||
    only?.get("event") !== "review-round" ||
    rev.truthy(only.get("cap_decision")) ||
    ld.aliasRepo(only.get("repo"), aliases) !== expected ||
    ld.aliasRepo(rev.projectRepoName(pre.repoDir), aliases) !== expected ||
    limit <= 1
  )
    return defer("unported review history");
  const projects = new Set([expected]);
  for (const name of aliases.keys()) if (aliases.get(name) === expected) projects.add(name);
  emit("verified projects: " + [...projects].sort().map(shellQuote).join(", "));
  const root = shellQuote(ld.optStr(a, "_repo_spelling") ?? pre.repoDir);
  const risk = shellQuote(ld.optStr(a, "risk") ?? "low");
  const ledger = shellQuote(ld.optStr(a, "ledger") ?? pre.ledgerPath);
  const catalog = shellQuote(
    ld.optStr(a, "catalog") ??
      f.pyJoin(f.pySplit(rev.catalogFile(undefined))[0], "scripts/../catalog.yaml"),
  );
  emit(
    "action: hold landing; run orch.py land-check --repo " +
      root +
      ' --repo-name "$CANONICAL_PROJECT" --ref ' +
      shellQuote(ref) +
      " --risk " +
      risk +
      ' --base "$REVIEW_BASE" --head "$REVIEW_HEAD"' +
      " --ledger " +
      ledger +
      " --catalog " +
      catalog,
  );
  return ld.given(a, "plan") ? 0 : 3;
}
