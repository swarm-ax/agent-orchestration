// B7a P9b: real Node CompositorPorts factory and top-level `landCheckCmd(argv, opts)` (#617).
import { existsSync, readFileSync, statSync } from "node:fs";

import { assetsPath, spawnExec } from "../../core/entry.ts";
import * as rh from "../review/node-round-helpers.ts";
import * as rio from "../review/node-round-io.ts";
import { parseLandCheck } from "../shared/namespace.ts";
import type { CommandResult } from "../shared/result.ts";
import * as p8 from "./entry-p8.ts";
import * as ld from "./entry.ts";
import * as nf from "./node-facts.ts";
import * as nr from "./node-reviews.ts";

const { forge: f } = rio;
type Env = nf.p9a.NodeLandingEnv;
type Ns = Record<string, unknown>;
type NodeGate = p8.CompositorGate & nr.GateLike;
type NodePre = p8.CompositorPreflight & nr.PreSlice & { gate: NodeGate };
type NodePol = p8.CompositorPolicy & nr.PolSlice;
type Ctx = readonly [Ns, p8.CompositorPreflight, p8.CompositorPolicy];
export type NodeCompositorOptions = Partial<{
  closing: rio.forge.ClosingPorts;
  mergeChainAppend: (lp: string, entry: Ns, keys: readonly string[]) => void;
}>;
export type LandCheckCmdOptions = Omit<Env, "out"> &
  Partial<{ home: string; closing: rio.forge.ClosingPorts }>;

const GATE_RECORD_WARNING =
  "note: gate telemetry could not be recorded; restore the local ledger and gate index";
const G0 = { lastReason: null, landingDecision: null, protocolReminder: null };
const revOf = (p: string) => {
  const s = statSync(p, { throwIfNoEntry: false });
  return s === undefined ? null : [s.ino, s.size, s.mtimeMs];
};

export function nodeCompositorPorts(
  o: Env,
  opts: NodeCompositorOptions = {},
): p8.CompositorPorts<nr.RevEv, nr.RevApp> {
  const { p9a } = nf;
  let [gitDl, activeLedger]: [number | null, string] = [null, ""];
  const envO: Env = { ...o, gitDeadline: () => gitDl ?? o.gitDeadline?.() ?? null };
  const [files, clock] = [f.nodeStateFiles(o.cwd), p9a.nodeClock(envO)];
  const [locks, readJson] = [f.nodeLocks(clock), nf.nodeReadJson(o.env, o.cwd)];
  const ghCache: rio.forge.RollupCache = {};
  const exp = (p: string) => f.pyJoin(o.cwd, f.expandUser(p, o.env));
  const apOf = (a: ld.LandArgs) =>
    exp(ld.optStr(a, "assets") ?? assetsPath(o.env, o.env["HOME"] ?? ""));
  const ledgerOf = (a: ld.LandArgs) =>
    exp(ld.optStr(a, "ledger") ?? f.pyJoin(f.pySplit(files.abspath(apOf(a)))[0], "ledger.jsonl"));
  let [snap, snapRev]: [ReturnType<typeof nr.readLedger> | null, unknown] = [null, null];
  const lockPath = (p: string) => f.reviewsLockPath(files.realpath(p));
  const recheck: rio.forge.RecheckPorts = {
    lock: (dl, work) => f.boundedLock(locks, clock, lockPath(activeLedger), dl, work),
    revision: () => revOf(activeLedger),
    refreshLocked: () => void (snap = null),
  };
  const writer = (lp: string, pre: nr.PreSlice) => {
    const sa = { map: pre.assets, text: pre.decidedAssets.decided };
    return rio.reviewWriter(lp, sa, { env: o.env, skillVersion: rh.installedVersion() });
  };
  const makeGate = (a: Ns, lp: string, as: rh.RoundAssets, root: () => string, out: Env["out"]) => {
    const grants = new Map<string, rio.forge.PyJson>();
    const [{ id, ref }, ports] = [ld.gateKey(a), rio.nodeGatePorts(lp, as, o.env, o.cwd, out)];
    const record = (result: Parameters<typeof rio.recordGate>[2], rec = true) => {
      gate.lastReason = result?.reason ?? null;
      if (!rec || (result && a["_revalidate_only"] === true)) return;
      const repo = result ? (gate.repo ?? nf.logRepo(o, root(), ld.repoAliases(as.map))) : null;
      const data: rio.Gate = {
        gate: id,
        label: typeof ref === "string" ? ref : null,
        repo: () => repo ?? gate.repo ?? nf.logRepo(o, root(), ld.repoAliases(as.map)),
        now: () => rio.parseStamp(rh.nowIso(a["now"])),
        inputs: () => (gate.inputs ? f.toPy(gate.inputs as ld.JsonObject) : null),
        retryAfter: null,
        grants,
      };
      try {
        rio.recordGate(ports, data, result);
      } catch (e) {
        if (!(e instanceof rh.Defer) && rh.deferralReason(e) === undefined) throw e;
        ports.print(GATE_RECORD_WARNING);
      }
    };
    const hold = (reason: string, action?: string | null, rec = true, emit = out): number => {
      const act = action !== undefined && action !== null && action !== "";
      record(act ? { reason, action } : { reason }, rec);
      if (act) emit(`action: ${action}`);
      return 3;
    };
    const recordPassed = () => record(null);
    const gate: NodeGate = { ...G0, deferReminder: () => undefined, hold, recordPassed };
    return { gate, grants };
  };
  const ctxOf = (c: Ctx): nr.RC => {
    const [a, pre, pol] = [c[0], c[1] as NodePre, c[2] as NodePol];
    const w = writer(pol.ledgerPath, pre);
    const defMC = (_: string, e: Ns) => {
      const h = w(e, () => undefined);
      if (h !== undefined) throw new f.PyOSError(h);
    };
    const [git, exec] = [nf.nodeCheckoutGit(envO, pre.repoDir), o.exec ?? spawnExec];
    return { o: envO, a, pre, pol, git, exec, recheck, appendMC: opts.mergeChainAppend ?? defMC };
  };
  const dirOf = (a: ld.LandArgs) => p9a.defaultRepoDir(ld.optStr(a, "repo") ?? ".", o.env, o.cwd);
  return {
    out: o.out,
    env: o.env,
    monotonic: () => clock.monotonic(),
    defaultLedgerPath: ledgerOf,
    queueStatus: (a) => {
      const cl = opts.closing ?? nr.defaultClosing(envO, ledgerOf(a), dirOf(a), true);
      return f.receiptQueueStatus(p9a.nodeStatusPorts(envO, a, cl), a);
    },
    reviewFix: (a, h) => p9a.landingReviewFix(a, dirOf(a), a["repo_name"], a["target"], null, h),
    recheck,
    withGitDeadline: (dl, work) => {
      const prev = gitDl;
      gitDl = dl ?? null;
      try {
        return work();
      } finally {
        gitDl = prev;
      }
    },
    withSnapshot: (path, work) => {
      [activeLedger, snap, snapRev] = [path, null, null];
      const ensureLoaded = () => {
        if (snap === null) [snap, snapRev] = [nr.readLedger(path), revOf(path)];
      };
      const refreshIfChanged = () => snap !== null && !f.sameRevision(revOf(path), snapRev);
      return work({ invalidate: () => void (snap = null), ensureLoaded, refreshIfChanged });
    },
    reportGithubCi(_r, pr, dl) {
      const ev = (it: ld.ForgeItem, h: string, d: number | undefined) =>
        f.githubCheckEvidence(p9a.nodeGhContext(envO), it, h, d);
      f.reportGithubLandingCi(ev, ghCache, pr.item, pr.state.head, dl, this.out);
    },
    prepareReviewsLockDir: (p) => files.makedirs(f.pySplit(lockPath(p))[0]),
    refreshLockedScope: () => false,
    admissionHold: (r) => p9a.minimalIdentityRouter(new Map(), r).admissionHold(r),
    readReviewEntries: (p) => snap ?? nr.readLedger(p),
    protocolReminder: () => () => null,
    capLandingRecovery: () => ({ stopped: null, recovery: null, final: null }),
    landingInputs(a) {
      const emit = this.out;
      const env = { ...envO, out: emit };
      if (rh.isSet(a["idempotency_key"])) rh.defer("--idempotency-key");
      if (ld.optStr(a, "current_harness") !== undefined) rh.defer("--harness");
      const [ap, lp] = [apOf(a), ledgerOf(a)];
      const [as, lr] = [rh.readAssetsFile(ap), files.realpath(lp)];
      p9a.minimalIdentityRouter(as.map, null);
      let repoDir = exp(ld.optStr(a, "repo") ?? ".");
      const read = (x: ld.LandArgs) => (existsSync(apOf(x)) ? readFileSync(apOf(x), "utf8") : "");
      const decided = { decided: as.text, read };
      const { gate, grants } = makeGate(a, lp, as, () => repoDir, emit);
      const dirOk = statSync(repoDir, { throwIfNoEntry: false })?.isDirectory() === true;
      const argStop = ld.preflightArgumentsStop(a, lr, dirOk);
      if (argStop !== undefined) return nr.stopHold(a, gate, argStop, "preflight", emit);
      repoDir = dirOf(a);
      let pfObj: rio.forge.LandingPreflight | null = null;
      const closing = opts.closing ?? nr.defaultClosing(env, lp, repoDir, true);
      const onPrepared = (pf: rio.forge.LandingPreflight) => void (pfObj = pf);
      const f1 = { repoDir, assets: as.map, emit, ledgerPath: lp, full: a["full"] === true };
      const ports = { ...f1, decidedAssets: decided, closing, onPrepared };
      const facts = nf.nodePreflightFacts(env, ports);
      const lIn = { a, repoDir, ledgerRealpath: lr, assets: as.map, readJson, emit, facts };
      const res = ld.landingInputs(lIn);
      if ("rc" in res) return nr.stopHold(a, gate, res, "preflight", emit);
      Object.assign(a, res.a);
      const prepared = res.prepared ? { ...res.prepared, saved: res.saved } : null;
      const [clearing, item] = [ld.named(a, "clear_followup"), res.prepared?.item ?? null];
      const [catalogPath, assets] = [ld.optStr(a, "catalog") ?? "", as.map];
      const m1 = { gate, replay: res.replay, clearing, item, prepared, li: res, repoDir };
      const m2 = { assetsPath: ap, catalogPath, ledgerPath: lp, assets, decidedAssets: decided };
      return { ...m1, ...m2, closing, landingPreflight: pfObj, grants, gateInputs: {} };
    },
    landingPolicy(a, basePre) {
      const [pre, emit] = [basePre as NodePre, this.out];
      const env = { ...envO, out: emit };
      const { replay, repoDir, assets, li, prepared, ledgerPath } = pre;
      const [policy, rawAssets] = [li.loaded.parsed, assets];
      const adapter = prepared ? p9a.nodeLandingAdapter(env, a) : null;
      const pfO = { a, repoDir, assets, rawAssets, targetPolicy: policy, ledgerPath };
      const facts = nf.nodePolicyFacts(env, pfO);
      const p1 = { a, replay, assets, rawAssets, policy, prepared, adapter, readJson, emit };
      const p2 = { receiptMode: li.receiptMode, localTip: li.localTip, loaded: li.loaded, facts };
      const res = ld.landingPolicy({ ...p1, ...p2 });
      if ("rc" in res) return nr.stopHold(a, pre.gate, res, "policy", emit);
      pre.gate.repo = res.repo;
      return { assets, repo: res.repo, ledgerPath, lp: res, parsed: policy } satisfies NodePol;
    },
    precheck: (ctx) => {
      const [a, pre, pol] = [ctx[0], ctx[1] as NodePre, ctx[2] as NodePol];
      p9a.nodeLandingPrecheck(envO)(ctx);
      if (ld.named(a, "clear_followup")) rh.defer("--clear-followup");
      if (pol.lp.signal !== "none") rh.defer("live attestation");
      const fu = pre.assets.get("followups");
      if (Array.isArray(fu) && fu.length > 0) rh.defer("landing followups");
      writer(pol.ledgerPath, pre).check();
      const git = nf.nodeCheckoutGit(envO, pre.repoDir);
      nr.precheckEntries(pol.ledgerPath, a, pol.lp, git, o.env, true);
    },
    reviewEvidence: (c, cr, em) => nr.nodeReviewEvidence(ctxOf(c), cr, em),
    reviewApproval: (c, ev, cr, em) => nr.nodeReviewApproval(ctxOf(c), ev, cr, em),
    confirmObservedStatus: (c, app, em) => {
      const [a, pre, pol] = [c[0], c[1] as NodePre, c[2] as NodePol];
      const pf = pre.landingPreflight ?? rh.defer("missing landingPreflight");
      const adm = p9a.nodeAdmissionPorts({ ...envO, out: em }, a, pre.decidedAssets);
      const ad = { raw: pre.replay, ledgerRealpath: files.realpath(pol.ledgerPath) };
      const qualifying = app.qualifying ? f.toPy(app.qualifying as unknown as ld.JsonObject) : null;
      const ready = app.ready.map((r) => f.toPy(r as unknown as ld.JsonObject));
      const { repo, ref, required } = pol.lp;
      const r1 = { repoDir: pre.repoDir, repo, ref, current: pf.current, required };
      const stop = f.confirmReviewedStatus(adm, a, ad, { ...r1, qualifying, ready });
      return nr.stopHold(a, pre.gate, stop, "receipt-or-forge", em);
    },
    approvedLanding: (c, ev, app, cap, em) => nr.nodeApprovedLanding(ctxOf(c), ev, app, cap, em),
  };
}

export function landCheckCmd(argv: readonly string[], opts: LandCheckCmdOptions): CommandResult {
  const a0 = argv[0] ?? "";
  const lead = a0 === "land-check" || a0 === "--harness" || a0.startsWith("--harness=");
  const home = opts.home ?? opts.env["HOME"];
  const p = parseLandCheck(lead ? argv : ["land-check", ...argv], { cwd: opts.cwd, home });
  if (p.status !== "ok") return p;
  const lines: string[] = [];
  const co = opts.closing ? { closing: opts.closing } : {};
  const ports = nodeCompositorPorts({ ...opts, out: (l) => void lines.push(l) }, co);
  try {
    const exitCode = p8.landCheckCmd({ ...p.namespace }, ports);
    return { status: "handled", exitCode, stdout: lines.map((l) => `${l}\n`).join(""), stderr: "" };
  } catch (e) {
    const why = e instanceof rh.Defer ? e.message : rh.deferralReason(e);
    if (why !== undefined) return { status: "defer", reason: why };
    throw e;
  }
}
