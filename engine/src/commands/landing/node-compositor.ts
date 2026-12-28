// B7a P9b: real Node CompositorPorts factory and top-level `landCheckCmd(argv, opts)` (#617).
import { existsSync, readFileSync, statSync } from "node:fs";

import { spawnUtf8Exec } from "../../core/entry.ts";
import * as rh from "../review/node-round-helpers.ts";
import {
  forge as f,
  reviewWriter,
  recordGate,
  parseStamp,
  nodeGatePorts,
  type Gate,
} from "../review/node-round-io.ts";
import { helpText } from "../shared/help.ts";
import { parseLandCheck } from "../shared/namespace.ts";
import * as p8 from "./entry-p8.ts";
import * as ld from "./entry.ts";
import * as nf from "./node-facts.ts";
import * as nr from "./node-reviews.ts";
type Env = nf.p9a.NodeLandingEnv;
type Ns = Record<string, unknown>;
type NodeGate = p8.CompositorGate & nr.GateLike;
type NodePre = p8.CompositorPreflight &
  nr.PreSlice & { gate: NodeGate; owners: readonly ld.LegacyOwner[] };
type NodePol = p8.CompositorPolicy &
  nr.PolSlice & { binding?: Exclude<ReturnType<typeof ld.planBinding>, string | undefined> };
type Ctx = readonly [Ns, p8.CompositorPreflight, p8.CompositorPolicy];
export type NodeCompositorOptions = Partial<{
  closing: f.ClosingPorts;
  mergeChainAppend: (lp: string, entry: Ns, keys: readonly string[]) => void;
}>;
export type LandCheckCmdOptions = Omit<Env, "out"> &
  Partial<{ home: string; closing: f.ClosingPorts; private: Ns }>;
const GATE_RECORD_WARNING =
  "note: gate telemetry could not be recorded; restore the local ledger and gate index";
const G0 = { lastReason: null, landingDecision: null, protocolReminder: null };

export function nodeCompositorPorts(
  o: Env,
  opts: NodeCompositorOptions = {},
): p8.CompositorPorts<nr.RevEv, nr.RevApp> {
  let [gitDl, activeLedger]: [number | null, string] = [null, ""];
  const envO: Env = Object.assign({}, o, { gitDeadline: () => gitDl ?? o.gitDeadline?.() ?? null });
  const [files, clock] = [f.nodeStateFiles(o.cwd), nf.p9a.nodeClock({ ...envO })];
  const readJson = nf.nodeReadJson(o.env, o.cwd);
  let locks = f.nodeLocks({ ...clock });
  const ghCache: f.RollupCache = {};
  const { exp, apOf, ledgerOf, lockPath } = nf.landingPaths(o, files);
  let snap = nr.governanceSnapshot(activeLedger, o.env);
  let checkNames: (entries: ReturnType<typeof nr.readLedger>) => void = () => undefined;
  let verifyInputs: () => void = () => undefined;
  const recheck: f.RecheckPorts = {
    lock: (dl, work) => f.boundedLock(locks, clock, lockPath(activeLedger), dl, work),
    revision: () => snap.revision(),
    refreshLocked: () => snap.invalidate(),
    advanceIfUnaffected: (cur) => snap.advanceIfUnaffected(cur),
    reloadUnlocked: () => snap.reloadUnlocked(),
  };
  const writer = (lp: string, pre: NodePre) => {
    const sa = { map: pre.assets, text: pre.decidedAssets.decided };
    return reviewWriter(lp, sa, { env: o.env, skillVersion: rh.installedVersion() });
  };
  const makeGate = (a: Ns, lp: string, as: rh.RoundAssets, root: () => string, out: Env["out"]) => {
    const grants = new Map<string, f.PyJson>();
    const [{ id, ref }, ports] = [ld.gateKey(a), nodeGatePorts(lp, as, o.env, o.cwd, out)];
    let gate: NodeGate;
    // A native review may receive a narrower gate. Keep the recorder's inputs in sync.
    const setInputs = (inputs: Ns | undefined) => {
      if (inputs === undefined) delete gate.inputs;
      else gate.inputs = inputs;
    };
    const record = (result: Parameters<typeof recordGate>[2], rec = true) => {
      gate.lastReason = result?.reason ?? null;
      if (!rec || a["plan"] === true || (result && a["_revalidate_only"] === true)) return;
      const repo = result ? (gate.repo ?? nf.logRepo(o, root(), ld.repoAliases(as.map))) : null;
      const data: Gate = {
        gate: id,
        label: typeof ref === "string" ? ref : null,
        repo: () => repo ?? gate.repo ?? nf.logRepo(o, root(), ld.repoAliases(as.map)),
        now: () => parseStamp(rh.nowIso(a["now"])),
        inputs: () => (gate.inputs ? f.toPy(gate.inputs as ld.JsonObject) : null),
        retryAfter: null,
        grants,
      };
      try {
        recordGate(ports, data, result);
      } catch (e) {
        if (!(e instanceof rh.Defer) && rh.deferralReason(e) === undefined) throw e;
        ports.print(GATE_RECORD_WARNING);
      }
    };
    const hold: nr.GateLike["hold"] = (
      reason,
      action,
      rec = true,
      emit = out,
      detail,
      followups,
    ) => {
      const act = action !== undefined && action !== null && action !== "";
      const told = { ...(act ? { action } : {}), ...(detail === undefined ? {} : { detail }) };
      record({ reason, ...told, ...(followups ? { followups } : {}) }, rec);
      if (act) emit(`action: ${action}`);
      return 3;
    };
    const recordPassed = () => record(null);
    gate = { ...G0, deferReminder: () => undefined, hold, recordPassed, setInputs };
    return { gate, grants };
  };
  const ctxOf = (c: Ctx): nr.RC => {
    const [a, pre, pol] = [c[0], c[1] as NodePre, c[2] as NodePol];
    const w = writer(pol.ledgerPath, pre);
    const defMC = (_: string, e: Ns) => {
      const h = w(e, () => undefined);
      if (h !== undefined) throw new f.PyOSError(h);
    };
    const [git, exec] = [nf.nodeCheckoutGit(envO, pre.repoDir), o.exec ?? spawnUtf8Exec];
    const entries = snap.entries();
    return {
      o: Object.assign({}, envO, { assets: pre.assets }),
      a,
      // Keep the gate shared. Only gateInputs is rebound by nodeReviewEvidence below.
      pre: Object.assign({}, pre),
      pol: { ...pol },
      git,
      exec,
      recheck,
      planRef: pol.binding?.label,
      appendMC: opts.mergeChainAppend ?? defMC,
      ...(entries ? { entries } : {}),
    };
  };
  const dirOf = (a: ld.LandArgs) =>
    nf.p9a.defaultRepoDir(ld.optStr(a, "repo") ?? ".", o.env, o.cwd);
  return {
    out: o.out,
    env: o.env,
    monotonic: () => clock.monotonic(),
    defaultLedgerPath: ledgerOf,
    queueStatus: (a) => {
      const cl = opts.closing ?? nf.receiptClosing(envO, ledgerOf(a), dirOf(a), true);
      const status = nf.p9a.nodeStatusPorts(envO, a, cl, apOf(a));
      return f.receiptQueueStatus(status, a);
    },
    reviewFix: (a, h) => nf.p9a.landingReviewFix(a, dirOf(a), a["repo_name"], a["target"], null, h),
    // Only lockSnap needs the local preflight files.
    recheck: {
      ...recheck,
      revision: () => {
        verifyInputs();
        return recheck.revision();
      },
    },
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
      activeLedger = path;
      snap = nr.governanceSnapshot(path, o.env);
      const result = work(snap);
      snap.persist();
      return result;
    },
    // One-call landing buffers output. Pass its emitter explicitly so scriptc can type the receiver.
    reportGithubCi(_r, pr, dl, emit) {
      const ev = (it: ld.ForgeItem, h: string, d: number | undefined) =>
        f.githubCheckEvidence(nf.p9a.nodeGhContext({ ...envO }), it, h, d);
      f.reportGithubLandingCi(ev, ghCache, pr.item, pr.state.head, dl, emit ?? o.out);
    },
    prepareReviewsLockDir: (p) => files.makedirs(f.pySplit(lockPath(p))[0]),
    refreshLockedScope: () => false,
    admissionHold: (r) => nf.p9a.minimalIdentityRouter(new Map(), r).admissionHold(r),
    readReviewEntries: (p) => snap.entries() ?? nr.readLedger(p),
    protocolReminder: (a, pol, entries) => nr.protocolReminder(a, { ...(pol as NodePol) }, entries),
    capLandingRecovery: (c, entries, em) => p8.capLandingRecovery({ ...ctxOf(c), entries }, em),
    landingInputs(a, output) {
      const emit = output ?? o.out;
      if (ld.optStr(a, "current_harness") !== undefined) rh.defer("--harness");
      const [ap, lp] = [apOf(a), ledgerOf(a)];
      const state = ld.optStr(a, "forge_state");
      const target = ld.optStr(a, "target")?.toLowerCase() ?? "";
      if (target.startsWith("https:-") || target.startsWith("http:-")) rh.defer("flattened target");
      const inputs = [ap];
      if (state !== undefined && state !== "") inputs.push(exp(state));
      verifyInputs = nr.watchInputs(dirOf(a), inputs, o.env, ld.named(a, "target"));
      const [as, lr] = [nf.seen(rh.readAssetsFile(ap, true), o.env), files.realpath(lp)];
      nf.checkGlobalPools(as.map);
      const env: Env = Object.assign({}, envO, { out: emit, assets: as.map });
      const owners = nr.validatedOwners(as.map);
      nf.p9a.minimalIdentityRouter(as.map, null);
      let repoDir = exp(ld.optStr(a, "repo") ?? ".");
      const read = nf.admissionReader(dirOf(a), () =>
        existsSync(ap) ? readFileSync(ap, "utf8") : "",
      );
      const decided: f.DecidedAssets = { decided: as.text, read: (_a) => read() };
      const { gate, grants } = makeGate(a, lp, as, () => repoDir, emit);
      const dirOk = statSync(repoDir, { throwIfNoEntry: false })?.isDirectory() === true;
      const argStop = ld.preflightArgumentsStop(a, lr, dirOk);
      if (argStop !== undefined) return nr.stopHold<NodeGate>(a, gate, argStop, "preflight", emit);
      repoDir = dirOf(a);
      const captured: { value: f.LandingPreflight | null } = { value: null };
      const closing = opts.closing ?? nf.receiptClosing(env, lp, repoDir, true);
      const onPrepared = (pf: f.LandingPreflight) => void (captured.value = pf);
      const f1 = { repoDir, assets: as.map, emit, ledgerPath: lp, full: a["full"] === true };
      const catalogPath = ld.optStr(a, "catalog") ?? "";
      const catalog: NonNullable<nf.NodePreflightFactsOptions["catalog"]> = {
        assetsPath: ap,
        catalogPath,
      };
      const ports = { ...f1, catalog, decidedAssets: decided, closing, onPrepared };
      const facts = nf.nodePreflightFacts(env, { ...ports });
      const lIn = { a, repoDir, ledgerRealpath: lr, assets: as.map, readJson, emit, facts };
      const res = ld.landingInputs(lIn);
      if ("rc" in res) return nr.stopHold<NodeGate>(a, gate, res, "preflight", emit);
      Object.assign(a, res.a);
      const prepared: NodePre["prepared"] = res.prepared
        ? { item: res.prepared.item, state: res.prepared.state, saved: res.saved }
        : null;
      const [clearing, item] = [ld.named(a, "clear_followup"), res.prepared?.item ?? null];
      const assets = as.map;
      const m1 = { owners, gate, replay: res.replay, clearing, item, prepared, li: res, repoDir };
      const m2 = { assetsPath: ap, catalogPath, ledgerPath: lp, assets, decidedAssets: decided };
      const result: NodePre = {
        ...m1,
        ...m2,
        closing,
        landingPreflight: captured.value,
        grants,
        gateInputs: {},
        followups: {},
      };
      return Object.assign({}, result);
    },
    landingPolicy(a, basePre, output) {
      const [emit, pre] = [output ?? o.out, basePre as NodePre];
      const env: Env = Object.assign({}, envO, { out: emit, assets: pre.assets });
      const { replay, repoDir, assets, li, prepared, ledgerPath } = pre;
      const [policy, rawAssets] = [li.loaded.parsed, assets];
      const adapter = prepared ? nf.p9a.nodeLandingAdapter(env, a) : null;
      const pfO = { a, repoDir, assets, rawAssets, targetPolicy: policy, ledgerPath };
      const ledgerRepos: ld.PolicyFacts["ledgerRepos"] = (ref, _strict, signal) => {
        const git = nf.nodeCheckoutGit(env, repoDir);
        nr.precheckPolicy(a, { ref, signal, approvalAssets: assets }, git, o.env, !prepared);
        snap.ensureLoaded();
        const claim = nr.nameClaim(nr.reviewOnlyForgeRef(a, ref)) ?? ref;
        const names = nr.ledgerNames(snap.entries() ?? [], claim, git, emit);
        checkNames = (entries) => {
          const prior = names.filter((n) => n !== pre.gate.repo);
          const next = nr.ledgerNames(entries, ref, git).filter((n) => n !== pre.gate.repo);
          if (!f.sameRevision(prior, next)) rh.defer("landing repository identity changed");
        };
        return names;
      };
      const facts: ld.PolicyFacts = {
        ...nf.nodePolicyFacts(env, pfO),
        ledgerRepos,
        legacyItemRefs: () => pre.owners,
      };
      const p1 = {
        a,
        replay,
        assets,
        rawAssets,
        policy,
        prepared: prepared ? { item: prepared.item, state: prepared.state } : null,
        adapter,
        readJson,
        emit,
      };
      const p2 = {
        receiptMode: li.receiptMode,
        localTip: li.localTip,
        loaded: { invalid: li.loaded.invalid, identity: li.loaded.identity },
        facts,
      };
      const res = ld.landingPolicy({ ...p1, ...p2 });
      if ("rc" in res) {
        if (res.lastReason === "repo-identity" && ld.named(a, "plan_ref"))
          rh.defer("plan transfer ledger identity");
        return nr.stopHold<NodeGate>(a, pre.gate, res, "policy", emit);
      }
      Object.assign(pre.gate, { repo: res.repo });
      const result: NodePol = { assets, repo: res.repo, ledgerPath, lp: res, parsed: policy };
      if (ld.optStr(a, "plan_ref") !== undefined) {
        if (prepared && ld.given(prepared.state, "linked_issues"))
          rh.defer("plan transfer live identity");
        snap.ensureLoaded();
        const binding = ld.planBinding(a, res, snap.entries() ?? [], replay);
        if (typeof binding === "string") {
          emit(`action: ${binding}`);
          return 3;
        }
        if (binding) result.binding = binding;
      }
      return { ...result };
    },
    precheck: (ctx) => {
      const [a, pre, pol] = [ctx[0], ctx[1] as NodePre, ctx[2] as NodePol];
      nf.p9a.nodeLandingPrecheck(envO)(ctx);
      const catalog = nr.loadCat(pre, existsSync);
      const now = nr.nowOf(pol.lp.now);
      if (ld.given(a, "available")) ld.standingEmergencyAccess(pol.assets, catalog, now);
      if (ld.given(a, "receipt") && a["operation"] === "merge" && !pol.lp.queue) {
        const advice = nf.p9a.nodeAdvicePorts(envO);
        f.advicePlan({ ...advice, assets: () => pol.assets }, a);
      }
      if (a["risk"] === "high" || (pre.prepared && pol.lp.required)) {
        const { assets, item, prepared, followups } = pre;
        const linked = ld.oneCall(a) ? (prepared?.state.linked_issues ?? []) : [];
        const policy = pol.lp;
        const base = { a, assets, catalog: () => catalog, now, linked, item };
        if (followups) followups.plan = nr.planFollowups({ ...base, policy: { ...policy } });
      }
      if (a["plan"] !== true) writer(pol.ledgerPath, pre).check();
      const git = nf.nodeCheckoutGit(envO, pre.repoDir);
      let alternate: rh.Defer | undefined;
      const later = (run: () => void) => {
        try {
          if (alternate === undefined) run();
        } catch (e) {
          if (!(e instanceof rh.Defer)) throw e;
          alternate = e;
        }
      };
      const issues = pre.prepared?.state.linked_issues ?? [];
      const check = nr.entryCheck(a, pol.lp, git, o.env, true, issues, later);
      const checkSelection = nr.protocolSelectionCheck(pol.lp);
      const checkLegacy = nr.legacyCheck(pol.lp);
      verifyInputs();
      if (pol.lp.legacyItem) locks = f.nodeLocks({ ...clock }, snap.precheckChanges);
      snap.configure({
        a,
        p: pol.lp,
        issues,
        check: (row) => {
          checkSelection(row);
          checkLegacy(row);
          if (!pol.binding || row.ref !== pol.binding.label) check(row);
        },
        checkNames,
        checkRanges: (rows, entries) => {
          if (pol.binding && typeof ld.planBinding(a, pol.lp, entries, pre.replay) !== "object")
            rh.defer("plan transfer ledger changed");
          const rc: nr.RC = { ...ctxOf(ctx), entries };
          if (!p8.checkCap(rc, alternate)) nr.checkRanges(() => ({ ...rc, catalog }), rows, a);
        },
      });
      const { followups, decidedAssets } = pre;
      if (followups && !pre.clearing)
        followups.retro = nr.planRetro(a, { ...pol }, decidedAssets.decided, snap.entries() ?? []);
    },
    reviewEvidence: (c, cr, em) => {
      const rc = ctxOf(c);
      try {
        return nr.nodeReviewEvidence(rc, cr, em);
      } finally {
        (c[1] as NodePre).gateInputs = rc.pre.gateInputs;
      }
    },
    reviewApproval: (c, ev, cr, em) => nr.nodeReviewApproval(ctxOf(c), ev, cr, em),
    confirmObservedStatus: (c, app, em) => {
      const [a, pre, pol] = [c[0], c[1] as NodePre, c[2] as NodePol];
      const pf = pre.landingPreflight ?? rh.defer("missing landingPreflight");
      const env: Env = Object.assign({}, envO, { out: em, assets: pre.assets });
      const adm = nf.p9a.nodeAdmissionPorts(env, a, pre.decidedAssets);
      const ad = { raw: pre.replay, ledgerRealpath: files.realpath(pol.ledgerPath) };
      const qualifying = app.qualifying ? f.toPy(app.qualifying as unknown as ld.JsonObject) : null;
      const ready = app.ready.map((r) => f.toPy(r as unknown as ld.JsonObject));
      const { repo, ref, required } = pol.lp;
      const r1 = { repoDir: pre.repoDir, repo, ref, current: pf.current, required };
      const stop = f.confirmReviewedStatus(adm, a, ad, { ...r1, qualifying, ready });
      return nr.stopHold<NodeGate>(a, pre.gate, stop, "receipt-or-forge", em);
    },
    approvedLanding: (c, ev, app, cap, em) => nr.nodeApprovedLanding(ctxOf(c), ev, app, cap, em),
  };
}

export function landCheckCmd(
  argv: readonly string[],
  opts: LandCheckCmdOptions,
): Exclude<ReturnType<typeof parseLandCheck>, { status: "ok" }> {
  const a0 = argv[0] ?? "";
  const lead = a0 === "land-check" || a0 === "--harness" || a0.startsWith("--harness=");
  const help = helpText("land-check", a0 === "land-check" ? argv.slice(1) : argv, opts.env);
  if (help !== undefined) return { status: "handled", exitCode: 0, stdout: help, stderr: "" };
  const home = opts.home ?? opts.env["HOME"];
  const p = parseLandCheck(lead ? argv : ["land-check", ...argv], { cwd: opts.cwd, home });
  if (p.status !== "ok") return p;
  // A plain answer would skip the key's receipt, and `--status` answers before any input is read.
  if (p.namespace["idempotency_key"] !== undefined)
    return { status: "defer", reason: "--idempotency-key" };
  const lines: string[] = [];
  const co: NodeCompositorOptions = opts.closing ? { closing: opts.closing } : {};
  const env: Env = Object.assign({}, opts, { out: (l: string) => void lines.push(l) });
  const replay = nf.replayObjects(opts.exec ?? spawnUtf8Exec);
  const ports = nodeCompositorPorts(Object.assign(env, { exec: replay.exec }), co);
  try {
    rh.checkInlineAvailable(ld.optStr(p.namespace, "available") ?? "");
    const invalid = nf.offersAssetsError(p.namespace, env);
    if (invalid !== undefined) return invalid;
    const exitCode = p8.landCheckCmd({ ...p.namespace, ...opts.private }, ports, (a) =>
      p8.planDiscovery(a, ports, (root) => nf.nodeCheckoutGit(env, root)),
    );
    return { status: "handled", exitCode, stdout: lines.map((l) => `${l}\n`).join(""), stderr: "" };
  } catch (e) {
    const why = e instanceof rh.Defer ? e.message : rh.deferralReason(e);
    if (why !== undefined) return { status: "defer", reason: why };
    throw e;
  } finally {
    replay.close();
  }
}
