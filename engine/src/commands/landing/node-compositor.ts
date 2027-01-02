import { spawnUtf8Exec } from "../../core/entry.ts";
import { readRegularFile, existsSync, statSync } from "../../regular-file.ts";
import * as rh from "../review/node-round-helpers.ts";
import { forge as f, reviewWriter } from "../review/node-round-io.ts";
import { assetsUnchanged } from "./assets-watch.ts";
import * as p8 from "./entry-p8.ts";
import * as ld from "./entry.ts";
import * as nf from "./node-facts.ts";
import { makeLandingGate, type NodeGate } from "./node-landing-gate.ts";
import * as nr from "./node-reviews.ts";
type Env = nf.p9a.NodeLandingEnv;
type Ns = Record<string, unknown>;
type NodePre = p8.CompositorPreflight &
  nr.PreSlice & { gate: NodeGate; owners: readonly ld.LegacyOwner[] };
type NodePol = p8.CompositorPolicy &
  nr.PolSlice & { binding?: Exclude<ReturnType<typeof ld.planBinding>, string | undefined> };
type Ctx = readonly [Ns, p8.CompositorPreflight, p8.CompositorPolicy];
export type NodeCompositorOptions = Partial<{
  direct: boolean;
  closing: f.ClosingPorts;
  reportReason: (reason: string | null) => void;
  locked: () => void;
  lockMeter: f.LockMeter | undefined;
  onLockTimeout: () => void;
  mergeChainAppend: (lp: string, entry: Ns, keys: readonly string[]) => void;
}>;
export function nodeCompositorPorts(
  o: Env,
  opts: NodeCompositorOptions = {},
): p8.CompositorPorts<nr.RevEv, nr.RevApp> {
  let [gitDl, activeLedger]: [number | null, string] = [null, ""];
  const envO: Env = Object.assign({}, o, { gitDeadline: () => gitDl ?? o.gitDeadline?.() ?? null });
  const [files, clock] = [f.nodeStateFiles(o.cwd), nf.p9a.nodeClock({ ...envO })];
  const readJson = nf.nodeReadJson(o.env, o.cwd);
  const ghCache: f.RollupCache = {};
  const { exp, apOf, ledgerOf, lockPath } = nf.landingPaths(o, files);
  let snap = nr.governanceSnapshot(activeLedger, o.env);
  let plan: nr.PlanSession | undefined;
  let direct: nr.DirectSession | undefined;
  let checkNames: (entries: ReturnType<typeof nr.readLedger>) => void = () => undefined;
  let verifyInputs: (final?: boolean) => void = () => undefined;
  let precheckChanges: (() => void) | undefined;
  const locks = f.landingReviewsLock(
    o.env,
    () => files.realpath(activeLedger),
    () => clock.monotonic(),
    () => precheckChanges,
    opts.lockMeter,
  );
  const recheck: f.RecheckPorts = {
    lock: (dl, work) =>
      locks.lock(dl ?? gitDl ?? undefined, () => {
        opts.locked?.();
        return work();
      }),
    revision: () => snap.revision(),
    refreshLocked: () => snap.invalidate(),
    advanceIfUnaffected: (cur) =>
      (plan ?? direct)?.invalidated() !== true && snap.advanceIfUnaffected(cur),
    reloadUnlocked: () => ((plan ?? direct)?.reloading(), snap.reloadUnlocked()),
  };
  const retryLock = () => (direct?.retrying() === true ? locks.shared : undefined);
  const writer = (lp: string, pre: NodePre, key?: string) => {
    const [sa, lk] = [{ map: pre.assets, text: pre.decidedAssets.decided }, retryLock()];
    const wEnv = { env: o.env, skillVersion: rh.installedVersion(), ...(lk ? { locks: lk } : {}) };
    return reviewWriter(lp, sa, key === undefined ? { ...wEnv } : { ...wEnv, key: () => key });
  };
  const ctxOf = (c: Ctx): nr.RC => {
    const [a, pre, pol] = [c[0], c[1] as NodePre, c[2] as NodePol];
    const defMC = (_: string, e: Ns, _keys: readonly string[], key?: string) => {
      const h = writer(pol.ledgerPath, pre, key)(e, () => undefined);
      if (h !== undefined) throw new f.PyOSError(h);
    };
    const rawMC = opts.mergeChainAppend ?? defMC;
    const appendMC = direct ? direct.append(rawMC, opts.mergeChainAppend === undefined) : rawMC;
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
      plan,
      direct,
      appendMC,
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
      const cl = opts.closing ?? nf.receiptClosing(envO, ledgerOf(a), dirOf(a));
      const status = nf.p9a.nodeStatusPorts(envO, a, cl, apOf(a));
      return f.receiptQueueStatus(status, a);
    },
    reviewFix: (a, h) => nf.p9a.landingReviewFix(a, dirOf(a), a["repo_name"], a["target"], null, h),
    // Only lockSnap needs the local preflight files.
    recheck: {
      ...recheck,
      lock: (dl, work) => {
        const stable = recheck.lock(dl, work);
        verifyInputs(direct?.retrying());
        return stable;
      },
    },
    settle: (c, decide) => {
      const [a, pre, session] = [c[0], c[1] as NodePre, plan ?? direct];
      if (session === undefined) return decide();
      const hold = (reason: string, action: string, rec = true) => {
        a["_last_hold_reason"] = reason;
        return pre.gate.hold(reason, action, rec);
      };
      // Inline, because a compiled build would pass a copy of the gate.
      const reset = () => {
        pre.grants.clear();
        [pre.gate.landingDecision, pre.gate.lastReason, pre.gateInputs] = [null, null, {}];
        pre.gate.setInputs?.(undefined);
        nr.clearDecisionKeys(a);
      };
      const retry = () => ld.landCheckCommand(pre.replay);
      return session.settle({ hold, reset, retry, onTimeout: opts.onLockTimeout }, decide);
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
      locks.reset();
      precheckChanges = undefined;
      activeLedger = path;
      [plan, direct] = [undefined, undefined];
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
    admissionHold: (r) => {
      const router = nf.p9a.minimalIdentityRouter(new Map(), r);
      return (plan?.route(router) ?? router).admissionHold(r);
    },
    readReviewEntries: (p) => snap.entries() ?? nr.readLedger(p),
    protocolReminder: (a, pol, entries) => nr.protocolReminder(a, { ...(pol as NodePol) }, entries),
    linkedRecovery: (c, entries, em) => p8.linkedCapLandingRecovery({ ...ctxOf(c), entries }, em),
    capLandingRecovery: (c, entries, em) => p8.capLandingRecovery({ ...ctxOf(c), entries }, em),
    landingInputs(a, output) {
      const emit = output ?? o.out;
      const named = ld.optStr(a, "current_harness");
      const [ap, lp] = [apOf(a), ledgerOf(a)];
      const state = ld.optStr(a, "forge_state");
      const target = ld.optStr(a, "target")?.toLowerCase() ?? "";
      if (target.startsWith("https:-") || target.startsWith("http:-")) rh.defer("flattened target");
      const inputs: string[] = [];
      if (state !== undefined && state !== "") inputs.push(exp(state));
      const file = rh.readAssetsFile(ap, true);
      const as: rh.RoundAssets =
        named === undefined
          ? nf.seen(file, o.env)
          : { text: file.text, map: ld.harnessAliases(file.map, o.env, named) };
      const sameAssets = assetsUnchanged(ap, as.text);
      const forgeTarget = ld.named(a, "target");
      verifyInputs = nr.watchInputs(dirOf(a), inputs, o.env, forgeTarget, sameAssets);
      const lr = files.realpath(lp);
      nf.checkGlobalPools(as.map, ld.optStr(a, "available"));
      const env: Env = Object.assign({}, envO, { out: emit, assets: as.map });
      const owners = nr.validatedOwners(as.map);
      nf.p9a.minimalIdentityRouter(as.map, null);
      let repoDir = exp(ld.optStr(a, "repo") ?? ".");
      const read = nf.admissionReader(dirOf(a), () =>
        existsSync(ap) ? readRegularFile(ap, "utf8") : "",
      );
      const decided: f.DecidedAssets = { decided: as.text, read: (_a) => read() };
      const g = makeLandingGate(o, a, lp, as, () => repoDir, emit, opts.reportReason, retryLock);
      const { gate, grants } = g;
      const dirOk = statSync(repoDir, { throwIfNoEntry: false })?.isDirectory() === true;
      const argStop = ld.preflightArgumentsStop(a, lr, dirOk);
      if (argStop !== undefined) return nr.stopHold<NodeGate>(a, gate, argStop, "preflight", emit);
      repoDir = dirOf(a);
      if (!nr.withoutPython()) nr.deferIdentityCorrection((snap.ensureLoaded(), snap.entries()));
      const captured: { value: f.LandingPreflight | null } = { value: null };
      const closing = opts.closing ?? nf.receiptClosing(env, lp, repoDir);
      const onPrepared = (pf: f.LandingPreflight) => void (captured.value = pf);
      const f1 = { repoDir, assets: as.map, emit, ledgerPath: lp, full: a["full"] === true };
      const catalogPath = ld.optStr(a, "catalog") ?? "";
      const catalog = { assetsPath: ap, catalogPath };
      const sessions = nr.receiptSessions(a, lr, {
        locks,
        stage: files.stageText,
        realpath: () => files.realpath(activeLedger),
        inputs: (final) => verifyInputs(final),
        checkDeadline: () => nf.checkReceiptDeadline(env),
        deadline: () => env.gitDeadline?.() ?? undefined,
        realpathOf: (p) => files.realpath(f.expandUser(p, o.env)),
        snap: { ...snap },
      });
      [plan, direct] = sessions;
      const ports = { ...f1, catalog, decidedAssets: decided, closing, onPrepared, plan };
      const facts = nf.nodePreflightFacts(env, { ...ports });
      const lIn = { a, repoDir, ledgerRealpath: lr, assets: as.map, readJson, emit, facts };
      const res = ld.landingInputs(lIn);
      if ("rc" in res) return nr.stopHold<NodeGate>(a, gate, res, "preflight", emit);
      sessions[2](nf.receiptProbe(env, repoDir, res.target));
      // A plan's holds replay the arguments as given, before the range is inferred into `a`.
      const replay = a["plan"] === true ? { ...res.replay } : res.replay;
      Object.assign(a, res.a);
      const prepared: NodePre["prepared"] = res.prepared
        ? { item: res.prepared.item, state: res.prepared.state, saved: res.saved }
        : null;
      const clearing = ld.named(a, "clear_followup");
      const [item, assets] = [res.prepared?.item ?? null, as.map];
      const m1 = { owners, gate, replay, clearing, item, prepared, li: res, repoDir };
      const m2 = { assetsPath: ap, catalogPath, ledgerPath: lp, assets, decidedAssets: decided };
      const m3 = { closing, landingPreflight: captured.value, grants };
      const result: NodePre = { ...m1, ...m2, ...m3, gateInputs: {}, followups: {} };
      return Object.assign({}, result);
    },
    landingPolicy(a, basePre, output) {
      const [emit, pre] = [output ?? o.out, basePre as NodePre];
      const env: Env = Object.assign({}, envO, { out: emit, assets: pre.assets });
      const { replay, repoDir, assets, li, prepared, ledgerPath } = pre;
      const [policy, rawAssets] = [li.loaded.parsed, assets];
      const adapter = prepared ? nf.p9a.nodeLandingAdapter(env, a) : null;
      const load = () => {
        snap.ensureLoaded();
        return snap.entries() ?? [];
      };
      const pfO = { a, replay, repoDir, assets, rawAssets, targetPolicy: policy, ledgerPath };
      const ledgerRepos: ld.PolicyFacts["ledgerRepos"] = (ref, _strict, signal) => {
        const git = nf.nodeCheckoutGit(env, repoDir);
        nr.precheckPolicy(a, { ref, signal, approvalAssets: assets }, git);
        const claim = nr.nameClaim(nr.reviewOnlyForgeRef(a, ref)) ?? ref;
        const names = nr.ledgerNames(load(), claim, git, emit);
        checkNames = (entries) => {
          const prior = names.filter((n) => n !== pre.gate.repo);
          const next = nr.ledgerNames(entries, ref, git).filter((n) => n !== pre.gate.repo);
          if (!f.sameRevision(prior, next)) rh.defer("landing repository identity changed");
        };
        return names;
      };
      const nodeFacts = nf.nodePolicyFacts(env, { ...pfO, entries: load });
      const facts: ld.PolicyFacts = {
        ...nodeFacts,
        checkoutRef: (ref) => pre.gate.setCheckoutRef(nodeFacts.checkoutRef(ref)),
        ledgerRepos,
        legacyItemRefs: () => pre.owners,
      };
      const inputs = { a, assets, rawAssets, policy, adapter, readJson, emit, facts };
      const loaded = { invalid: li.loaded.invalid, identity: li.loaded.identity };
      const planned = () => nf.planContext(env, { ...pfO });
      const own = { direct: opts.direct, owners: pre.owners, planned, load, emit };
      const assetsPath = files.realpath(pre.assetsPath);
      const history = nf.aliasHistory(li, { ...pfO, ...own, assetsPath });
      const res = ld.landingPolicy({ ...li, ...inputs, loaded, projectConflict: history.conflict });
      if ("rc" in res) {
        if (history.report(res, o.out)) return res.rc;
        if (res.lastReason === "repo-identity") {
          if (ld.named(a, "plan_ref")) rh.defer("plan transfer ledger identity");
          const conflict = nf.foreignHistory(
            a,
            { repoDir, ledgerPath, assets, policy },
            res.gate?.repo ?? null,
            load(),
            a["plan"] === true ? o.out : emit,
          );
          if (conflict !== undefined) return conflict;
        }
        return nr.stopHold<NodeGate>(a, pre.gate, res, "policy", emit);
      }
      Object.assign(pre.gate, { repo: res.repo });
      if (plan || direct) pre.gate.pinPlanRepo(res.repo);
      const router = plan?.route(facts.router) ?? facts.router;
      const identity = { repo: res.repo, fixedRepo: res.fixedRepo, router };
      const result: NodePol = { assets, ledgerPath, lp: res, parsed: policy, ...identity };
      if (ld.optStr(a, "plan_ref") !== undefined) {
        if (prepared && ld.given(prepared.state, "linked_issues"))
          rh.defer("plan transfer live identity");
        const binding = ld.planBinding(a, res, load(), replay);
        if (typeof binding === "string") {
          emit(`action: ${binding}`);
          return 3;
        }
        if (binding) result.binding = binding;
      }
      return { ...result };
    },
    planPolicy: (pol) => (pol as NodePol).lp,
    precheck: (ctx) => {
      const [a, pre, pol] = [ctx[0], ctx[1] as NodePre, ctx[2] as NodePol];
      nf.p9a.nodeLandingPrecheck(envO)(ctx);
      const catalog = nr.loadCat(pre, existsSync);
      const now = pol.lp.now;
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
      const check = nr.entryCheck(a, pol.lp, git, true, issues, later);
      const checkSelection = nr.protocolSelectionCheck(pol.lp);
      const checkLegacy = pre.item === null ? undefined : nr.legacyCheck(pol.lp);
      verifyInputs();
      const facts = () => nf.planContext(envO, { ...pre, a });
      nr.bindPlan(plan, (entries) => ({ ...ctxOf(ctx), entries }), facts, catalog);
      if (pol.lp.legacyItem) precheckChanges = snap.precheckChanges;
      snap.configure({
        a,
        p: pol.lp,
        issues,
        check: (row, tail) => {
          checkSelection(row);
          checkLegacy?.(row);
          if (!pol.binding || row.ref !== pol.binding.label) check(row, tail);
        },
        checkNames,
        checkRanges: (rows, entries) => {
          const again = plan?.started() === true;
          const bound = again || !pol.binding || ld.planBinding(a, pol.lp, entries, pre.replay);
          const read =
            typeof bound === "string" || bound === undefined ? null : plan?.refresh(entries);
          if (again && read !== true) return;
          if (read === null || read === false) rh.defer("plan transfer ledger changed");
          const rc: nr.RC = { ...ctxOf(ctx), entries };
          const mk = () => ({ ...rc, git: nf.rangeSnapshot(rc.git), catalog });
          if (!p8.checkCap(rc, alternate)) nr.checkRanges(mk, rows, a, snap.refreshIfChanged);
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
        Object.assign(c[1], { gateInputs: rc.pre.gateInputs });
      }
    },
    reviewApproval: (c, ev, cr, em) => nr.nodeReviewApproval(ctxOf(c), ev, cr, em),
    confirmObservedStatus: (c, app, em) => {
      const [a, pre, pol] = [c[0], c[1] as NodePre, c[2] as NodePol];
      const pf = pre.landingPreflight;
      if (!pf) {
        const missing = ld.stop(ld.HOLD + "rerun land-check");
        return nr.stopHold<NodeGate>(a, pre.gate, missing, "preflight", em);
      }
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
