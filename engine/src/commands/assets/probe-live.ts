import { preference, preferenceNumber } from "../../core/assets.ts";
import { splitLines, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import * as res from "../shared/result.ts";
import { AssetsContentionError, AssetsTargetError } from "./lock.ts";
import { liveProbeArgs } from "./probe-argv.ts";
import * as discovery from "./probe-available.ts";
import * as h from "./probe-live-args.ts";
import * as defaults from "./probe-live-defaults.ts";
import { probeFileInRealParent, probeFiles, type ProbeCaller } from "./probe-paths.ts";
import * as pe from "./provider-edit.ts";
import * as tx from "./transaction.ts";

export type { QuotaSampleSink } from "./probe-sample-sink.ts";
export type LiveProbeOptions = h.StatusCommandOptions &
  defaults.ProbeCapabilitiesOptions &
  Partial<h.EnvProbes> & {
    readonly bridgedAvailability?: h.BridgeAvailability;
    readonly samplers?: h.ProbeSamplers;
    readonly onQuotaSamples?: defaults.QuotaSampleSink;
  };
type Pre = ReturnType<typeof loadPreflight>;

type Refresh = ReturnType<typeof prepareRefresh>;
type Ctx = Pre &
  ReturnType<typeof defaults.collectProbeResults> & {
    history: ReturnType<typeof defaults.planQuotaHistory>;
    refresh: Refresh;
  };

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const listP = (a: YamlMap) =>
  Array.isArray(a.get("providers")) ? (a.get("providers") as YamlValue[]).filter(h.isMap) : [];
const dec = (b: Buffer): string => {
  try {
    return UTF8.decode(b);
  } catch {
    res.deferNow("utf8");
  }
};

// The report runs before sampling too, so a grant it cannot read defers before any side effect.
function checkDefer(
  a: YamlMap,
  ps: readonly YamlMap[],
  r: Pre,
  existed: boolean,
  savedFast?: defaults.FastTierDefault[],
  admitPaths = true,
): defaults.FastTierDefault[] {
  if (existed) h.checkProbeGroups(ps, r.given);
  const fast = savedFast ?? defaults.fastTierDefaults(a, r, admitPaths);
  defaults.fastTierReport(fast, a, r.now.ms);
  return fast;
}

function mergeActs({ next: nextIn, assets: admitted }: Refresh, st: Ctx, emits: h.ProbeEmit[]) {
  const threshold = st.p.lowThreshold ?? preferenceNumber(st.a, "low_threshold", 85);
  const exhaustedThreshold =
    st.p.exhaustedThreshold ?? preferenceNumber(st.a, "exhausted_threshold", 98);
  const byId = new Map<string, YamlMap>();
  for (const p of listP(admitted)) {
    const id = h.strOf(p, "id");
    if (h.has(id)) byId.set(id, p);
  }
  let [next, worst] = [nextIn, 0];
  const tally: Record<string, number> = {};
  for (const act of st.acts) {
    if (!act.ok) {
      emits.push({ text: act.text, compact: true });
      tally["unverified"] = (tally["unverified"] ?? 0) + 1;
      continue;
    }
    const cur = byId.get(act.pid);
    const rec = cur === undefined ? {} : (h.yamlToPlain(cur) as h.ProbeRecord);
    const o = {
      cfg: act.cfg,
      assetsPath: st.raw,
      providerId: act.pid,
      now: st.now,
      threshold,
      exhaustedThreshold,
      manualReset: cur?.get("manual_reset") === true,
      worst,
    };
    const m = Object.hasOwn(act.res, "groups")
      ? h.mergeGroupSample(rec, act.res, o)
      : h.mergeAccountSample(rec, act.res, o);
    next = pe.editProviderLines(
      next,
      act.pid,
      m.fields as pe.ProviderFields,
      st.nowIso,
      m.clear,
      admitted,
    );
    emits.push(...m.emits);
    for (const [k, v] of Object.entries(m.tallyDelta)) tally[k] = (tally[k] ?? 0) + v;
    worst = m.worst;
  }
  return { next, tally, worst };
}

function prepareRefresh(
  base: string | undefined,
  a: YamlMap,
  st: Pre,
  fast: defaults.FastTierDefault[],
  ps: readonly YamlMap[],
  targets: readonly YamlMap[],
) {
  const kept = new Set(fast.map((d) => defaults.resolvePoolId(a, d.provider)));
  const approvals = h.planProbeApprovals(a, st.raw, st.now.ms, {
    catalog: st.catalog,
    preserveFast: (target) => kept.has(defaults.resolvePoolId(a, target)),
  });
  const lines = approvals.apply(pe.prepareAssetsLines(base, st.nowIso, { probe: true }), st.nowIso);
  h.checkProbeLayout(lines, a, targets, st.nowIso);
  let next = lines;
  const expired: string[] = [];
  if (base !== undefined)
    for (const p of ps) {
      const id = h.strOf(p, "id");
      if (h.has(id))
        next = h.clearProvider(next, p, id, {
          now: st.now,
          nowIso: st.nowIso,
          emits: expired,
          admitted: a,
        });
    }
  const body = next.join("\n");
  const text = h.stampUndated(body, h.checkFollowups(a), st.clock.seconds);
  if (text !== body) next = splitLines(text);
  const assets = h.admitProbe(text, st.harness).a;
  return { next, approvals: approvals.notices, expired, fast, assets };
}

function applyLockedPlan(base: string | undefined, st: Ctx) {
  const doc = h.probeDocument(base, st.harness);
  if (doc.existed !== st.existed) res.deferNow("existence changed");
  const sampled = st.acts.flatMap((act) => (act.ok ? [act.pid] : []));
  const unchanged = h.probeSaveRows(st, doc, sampled);
  const { a, providerIds } = doc;
  if (
    st.p.provider !== undefined &&
    defaults.resolvePoolId(a, st.p.provider) !== defaults.resolvePoolId(st.a, st.p.provider)
  )
    res.deferNow("probe selection changed");
  // Thresholds, TTL, durability and interval belong to the admitted invocation.
  if (st.history.kind === "append" && st.rows.length > 0) {
    defaults.checkProbeLayout(st.ledger, preference(a, "ledger.layout"), "defer");
    if (defaults.rotateAt(a) !== st.history.binding.rotation) res.deferNow("quota history changed");
  }
  if (st.evidenceLedger !== undefined)
    defaults.checkProbeLayout(st.evidenceLedger, preference(a, "ledger.layout"), "refuse");
  const visible = discovery.visible(a, listP(a), { ...st, providerIds });
  const prior = sampled.length === 0 ? undefined : st.refresh;
  const fast = checkDefer(a, visible, st, doc.existed, prior?.fast, false);
  // Python clears expiry before sampling. The writer wins changes made to those rows
  // during the sample, including a newly exhausted status.
  const expiries = prior
    ? discovery.visible(st.a, listP(st.a), st).filter((row) => unchanged(h.strOf(row, "id") ?? ""))
    : visible;
  const refresh = prepareRefresh(doc.preText, a, st, fast, expiries, []);
  return applyPlan(doc, st, refresh, { initial: prior ?? refresh });
}

const compactEmit = (text: string): h.ProbeEmit => ({ text, compact: true });

function applyPlan(
  { preText: base, existed: exists, bom }: ReturnType<typeof h.probeDocument>,
  st: Ctx,
  refreshed: Refresh,
  {
    initial = refreshed,
    summary,
    rerun,
  }: {
    initial?: Refresh;
    summary?: ReturnType<typeof discovery.probeFollowups>;
    rerun?: readonly string[];
  } = {},
) {
  const { next, fast, assets } = refreshed;
  const emits = [...initial.approvals, ...refreshed.expired].map(compactEmit);
  const m = mergeActs(refreshed, st, emits);
  emits.push(
    ...refreshed.approvals.filter((text) => !initial.approvals.includes(text)).map(compactEmit),
  );
  const body = exists
    ? pe.finalizeAssetsText(splitLines(base ?? ""), m.next)
    : (pe.finalizeAssetsText([], m.next) ?? "");
  const needsView =
    fast.length > 0 || st.harness === undefined || st.p.discovery.pairs !== undefined;
  const updated =
    body !== undefined && m.next !== next && needsView ? h.admitProbe(body, st.harness).a : assets;
  return {
    bytes: body === undefined ? undefined : Buffer.from(bom + body, "utf8"),
    emits,
    fastTier: defaults.fastTierReport(fast, updated, st.now.ms),
    summary: summary ?? discovery.probeFollowups(updated, st, rerun),
    tally: m.tally,
    worst: m.worst,
  };
}

function commitLive(
  st: Ctx,
  dry: ReturnType<typeof applyPlan>,
  rerun: readonly string[],
  o?: LiveProbeOptions,
  evidence?: ReturnType<typeof defaults.planProbeEvidence>,
): res.CommandResult {
  const unsaved = !st.existed && !st.p.init;
  const options = {
    full: st.p.full,
    given: st.given,
    unsaved,
    note: st.rows.length && st.history.kind === "skip" ? st.history.note : undefined,
  };
  const finalEvidence = () => evidence?.(true) ?? [];
  if (unsaved) return discovery.renderProbe(dry, dry.emits, finalEvidence(), options);
  if (evidence !== undefined && dry.bytes === undefined && st.acts.length === 0)
    return discovery.renderProbe(dry, dry.emits, evidence(), options);
  const verifyTarget = () => {
    if (tx.resolveAssetsTarget(st.raw, st.ops, { requireOpenable: true }) !== st.real)
      res.deferNow("assets target changed");
  };
  const txOpts: tx.AssetsTransactionOptions = {
    ...o,
    argv: rerun,
    create: st.p.init,
    durability: st.existed && preference(st.a, "daemon.durability") === "on",
    ops: st.ops,
    hooks: {
      ...o?.hooks,
      afterCheck: (event) => {
        o?.hooks?.afterCheck?.(event);
        verifyTarget();
      },
    },
  };
  let out = dry;
  try {
    if (st.real === undefined) res.deferNow("assets target changed");
    verifyTarget();
    tx.editAssetsTransaction(
      st.real,
      ({ bytes, exists }) => {
        verifyTarget();
        const base = exists ? dec(bytes) : undefined;
        out = base === st.snapshot ? dry : applyLockedPlan(base, st);
        return out.bytes;
      },
      txOpts,
    );
  } catch (err) {
    if (
      res.deferralReason(err) !== undefined ||
      res.finishedResult(err) !== undefined ||
      err instanceof AssetsTargetError
    )
      return res.handled(1, [
        `action: assets changed during write; rerun ${rerun.map(h.shellQuote).join(" ")}`,
      ]);
    if (err instanceof AssetsContentionError) return res.handled(1, [err.actionLine]);
    throw err;
  }
  const emits = [...out.emits];
  if (!defaults.flushSamples(st, emits))
    return res.handled(1, [
      `action: assets saved but quota history changed; rerun ${rerun.map(h.shellQuote).join(" ")}`,
    ]);
  return discovery.renderProbe(out, emits, finalEvidence(), options);
}

function readProbeAssets(
  raw: string,
  target: ReturnType<typeof h.probeAssetsTarget>,
  ops: tx.AssetsFileOps,
  requireExisting: boolean,
): string | undefined {
  try {
    if (target === undefined) {
      if (requireExisting) res.deferNow("probe needs an existing plain assets file");
      return undefined;
    }
    const { real } = target;
    if (requireExisting) return dec(defaults.readCapabilityAssets(raw, real));
    const snap = ops.readFile(real);
    if (target.exists !== (snap !== undefined)) res.deferNow("assets changed during the probe");
    h.checkProbeAccess(real);
    return snap === undefined ? undefined : dec(snap.bytes);
  } catch {
    res.deferNow("assets");
  }
}

function loadPreflight(p: h.ParsedLiveProbe, caller: ProbeCaller, o?: LiveProbeOptions) {
  const { env, cwd } = caller;
  const harness = h.detectHarness(env, p.discovery.kind === "capabilities");
  const targeted =
    p.capabilities || p.init || p.provider !== undefined || p.discovery.pairs !== undefined;
  const clock = h.parseLiveProbeNow(p.now, env);
  const ops: tx.AssetsFileOps = { ...tx.nodeAssetsFileOps(), ...o?.ops };
  const { assets, ledger, catalog, cacheDir } = probeFiles(caller, p);
  const { raw, shown: given, lexical } = assets;
  const kind = p.capabilities ? p.discovery.kind : undefined;
  const target = h.probeAssetsTarget(assets, ops, p.init);
  const snapshot = readProbeAssets(raw, target, ops, kind === "omitted");
  const loadedCatalog = defaults.loadCatalogOrEmpty(
    catalog,
    lexical,
    snapshot !== undefined || p.init,
  );
  if (loadedCatalog === undefined) res.deferNow("catalog");
  const doc = h.probeDocument(snapshot, harness);
  const evidenceLedger = kind === undefined ? undefined : probeFileInRealParent(ledger);
  if (evidenceLedger !== undefined)
    defaults.checkCapabilityConfiguration(kind, doc.a, caller, lexical, evidenceLedger);
  return {
    caller,
    env,
    cwd,
    harness,
    given,
    targeted,
    p: { ...p, catalog },
    ledger,
    evidenceLedger,
    cacheDir,
    catalog: loadedCatalog,
    clock,
    nowIso: clock.iso,
    now: clock.now,
    ops,
    raw,
    real: target?.real,
    ...doc,
  };
}

export function runLiveProbeCommand(
  argv: readonly string[],
  options?: LiveProbeOptions,
  flags?: Parameters<typeof liveProbeArgs>[0],
): res.CommandResult {
  return res.guarded(() => {
    const caller = h.liveCaller(options);
    const p =
      flags === undefined
        ? h.parseLiveProbeArgv(argv, caller.cwd)
        : liveProbeArgs(flags, caller.cwd, options?.bridgedAvailability);
    const pre = loadPreflight(p, caller, options);
    const { env, preText, existed, a } = pre;
    const { ps, targets } = discovery.resolveTargets(pre, listP(a), options);
    const fast = checkDefer(a, ps, pre, existed);
    const samplable = targets.filter((x) => h.inferProbe(x) !== undefined);
    const refreshed = prepareRefresh(preText, a, pre, fast, ps, samplable);
    // Check active host pauses before a readout can make a follow-up ready.
    const summary = discovery.probeFollowups(refreshed.assets, { ...pre, admitHostPauses: true });
    const initial = { ...pre, history: { kind: "none" } as const, refresh: refreshed };
    const pending = () =>
      samplable.length > 0 ||
      preText === undefined ||
      pe.finalizeAssetsText(splitLines(preText), refreshed.next) !== undefined;
    const evidence =
      pre.evidenceLedger !== undefined
        ? defaults.planProbeEvidence(pre.evidenceLedger, pre, pending)
        : undefined;
    const ttl = preference(a, "usage_cache_ttl_seconds");
    const cacheTtl = typeof ttl === "number" && Number.isFinite(ttl) && ttl >= 0 ? ttl : 300;
    const samplers = options?.samplers ?? defaults.defaultSamplers(env);
    const local = pre.targeted ? h.localSamplers(samplers, pre.ops) : samplers;
    const plans = defaults.prepareTargets(
      targets,
      { ...pre, fresh: p.fresh, cacheTtl },
      options?.samplers,
      local,
    );
    const known = defaults.collectProbeResults(
      plans.flatMap((t) => (t.kind === "local" ? [t.sample] : [])),
    );
    const live = plans.some((t) => t.kind === "live");
    const rerun = options?.rerunArgv ?? defaults.orchCommandWords(undefined, ["probe", ...argv]);
    const dry = applyPlan(
      pre,
      { ...initial, ...known },
      refreshed,
      known.acts.length === 0 ? { summary } : undefined,
    );
    const history = defaults.planQuotaHistory(
      pre,
      live ? undefined : known.rows,
      options?.onQuotaSamples,
    );
    return defaults
      .readyProbe(pre.raw, live, (mark) => {
        const result = live
          ? defaults.collectProbeResults(
              plans.map((t) => (t.kind === "local" ? t.sample : t.run())),
            )
          : known;
        const st: Ctx = { ...initial, ...result, history };
        const final = live ? applyPlan(pre, st, refreshed, { rerun }) : dry;
        mark("saving assets");
        return commitLive(st, final, rerun, options, evidence);
      })
      .execute();
  });
}
