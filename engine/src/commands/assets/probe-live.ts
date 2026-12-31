// Top-level live `probe` runner + `probe --init` under lock K (AC-16d3a, #618).
import { dirname, join, resolve } from "node:path";

import { assetsPath, preference, preferenceNumber } from "../../core/assets.ts";
import { splitLines, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import * as res from "../shared/result.ts";
import { AssetsContentionError, AssetsTargetError } from "./lock.ts";
import * as discovery from "./probe-available.ts";
import * as h from "./probe-live-args.ts";
import * as defaults from "./probe-live-defaults.ts";
import * as pe from "./provider-edit.ts";
import * as tx from "./transaction.ts";

type Rows = readonly h.QuotaSampleRow[];
export type QuotaSampleSink = (l: string, s: Rows, iso: string, min: number) => void;
export type LiveProbeOptions = h.StatusCommandOptions &
  Partial<h.EnvProbes> & {
    readonly cwd?: string;
    readonly bridgedAvailability?: h.BridgeAvailability;
    readonly samplers?: h.ProbeSamplers;
    readonly onQuotaSamples?: QuotaSampleSink;
  };
type Pre = ReturnType<typeof loadPreflight>;
type QuotaHistory =
  | { kind: "none" }
  | { kind: "skip"; note: string }
  | { kind: "append"; ledger: string; samples: Rows; min: number };
type Refresh = ReturnType<typeof prepareRefresh>;
type Ctx = Pre & { history: QuotaHistory; acts: readonly h.SampleAct[]; refresh: Refresh };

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
): defaults.FastTierDefault[] {
  if (existed) h.checkProbeGroups(ps, r.given);
  const fast = savedFast ?? defaults.fastTierDefaults(a, r);
  defaults.fastTierReport(fast, a, r.now.ms);
  return fast;
}

function mergeActs(nextIn: string[], st: Ctx, emits: h.ProbeEmit[]) {
  const threshold = st.p.lowThreshold ?? preferenceNumber(st.a, "low_threshold", 85);
  const exhaustedThreshold =
    st.p.exhaustedThreshold ?? preferenceNumber(st.a, "exhausted_threshold", 98);
  const byId = new Map<string, YamlMap>();
  const admitted = h.admitProbe(nextIn.join("\n"), st.harness).a;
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

function checkSamplePreferences(a: YamlMap, base: string | undefined, st: Ctx) {
  if (st.history.kind === "append") {
    const layout = preference(a, "ledger.layout");
    if (layout !== undefined && layout !== "single") res.deferNow("quota ledger layout");
    if (!defaults.supportsRotation(preference(a, "ledger.rotate_bytes"), base ?? ""))
      res.deferNow("quota ledger rotation");
  }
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
  return { next, approvals: approvals.notices, expired, fast };
}

function applyLockedPlan(base: string | undefined, st: Ctx) {
  const doc = h.probeDocument(base, st.harness);
  if (doc.existed !== st.existed) res.deferNow("existence changed");
  const sampled = st.acts.flatMap((act) => (act.ok ? [act.pid] : []));
  const unchanged = h.probeSaveRows(st, doc, sampled);
  const { a, providerIds } = doc;
  if (st.p.capabilities)
    defaults.checkProbeLayout(ledgerPath(st), preference(a, "ledger.layout"), "refuse");
  const visible = discovery.visible(a, listP(a), { ...st, providerIds });
  const prior = sampled.length === 0 ? undefined : st.refresh;
  const fast = checkDefer(a, visible, st, doc.existed, prior?.fast);
  // Python clears expiry before sampling. The writer wins changes made to those rows
  // during the sample, including a newly exhausted status.
  const expiries = prior
    ? discovery.visible(st.a, listP(st.a), st).filter((row) => unchanged(h.strOf(row, "id") ?? ""))
    : visible;
  const refresh = prepareRefresh(doc.preText, a, st, fast, expiries, []);
  return applyPlan(doc, st, refresh, prior);
}

const compactEmit = (text: string): h.ProbeEmit => ({ text, compact: true });

function applyPlan(
  { preText: base, existed: exists, a, bom }: ReturnType<typeof h.probeDocument>,
  st: Ctx,
  refreshed: Refresh,
  initial = refreshed,
  rerunAfterSampling?: readonly string[],
) {
  checkSamplePreferences(a, base, st);
  const { next, fast } = refreshed;
  const emits = [...initial.approvals, ...refreshed.expired].map(compactEmit);
  const m = mergeActs(next, st, emits);
  emits.push(
    ...refreshed.approvals.filter((text) => !initial.approvals.includes(text)).map(compactEmit),
  );
  const body = exists
    ? pe.finalizeAssetsText(splitLines(base ?? ""), m.next)
    : (pe.finalizeAssetsText([], m.next) ?? "");
  const merged = body ?? base ?? "";
  const text = h.stampUndated(merged, h.checkFollowups(a), st.clock.seconds);
  // Use the refreshed view for reports that read grants or follow-ups.
  const needsView =
    fast.length > 0 || st.harness === undefined || st.p.discovery.pairs !== undefined;
  const updated = text !== base && needsView ? h.admitProbe(text, st.harness).a : a;
  return {
    bytes: body === undefined && text === merged ? undefined : Buffer.from(bom + text, "utf8"),
    emits,
    fastTier: defaults.fastTierReport(fast, updated, st.now.ms),
    summary: discovery.probeFollowups(updated, st, rerunAfterSampling),
    tally: m.tally,
    worst: m.worst,
  };
}

function sampleMinutes(a: YamlMap): number {
  const m = preference(a, "ledger.quota_sample_min_minutes");
  return typeof m === "number" && Number.isInteger(m) && m >= 0 ? m : 15;
}

const ledgerPath = (st: Pre) => st.p.ledger ?? join(dirname(resolve(st.raw)), "ledger.jsonl");

function planQuotaHistory(st: Pre, samples: Rows): QuotaHistory {
  if (samples.length === 0 || (!st.existed && !st.p.init)) return { kind: "none" };
  const note = defaults.fixedClockWriteNote(st.p, st.env);
  if (note !== undefined) return { kind: "skip", note };
  return {
    kind: "append",
    ledger: ledgerPath(st),
    min: sampleMinutes(st.a),
    samples,
  };
}

function flushSamples(st: Ctx, emits: h.ProbeEmit[], sink?: QuotaSampleSink): boolean {
  if (st.history.kind !== "append") return true;
  const { ledger, samples, min } = st.history;
  try {
    if (sink) sink(ledger, samples, st.nowIso, min);
    else defaults.appendQuotaSamples(ledger, samples, st.nowIso, min, st.env);
  } catch (error) {
    if (res.deferralReason(error) !== undefined) return false;
    // Preserve a decided command result without exposing the private Finished class.
    const outcome = res.guarded(() => {
      throw error;
    }, "quota history failure");
    if (outcome.status === "handled") throw error;
    emits.push({
      text: "advisory: quota history could not be saved; restore ledger access and rerun probe",
      compact: true,
    });
  }
  return true;
}

const claudeDirOf = (r: Pre) => (configured: unknown) => {
  const own = typeof configured === "string" && configured !== "" ? configured : undefined;
  const fallback = h.has(r.env.CLAUDE_CONFIG_DIR) ? r.env.CLAUDE_CONFIG_DIR : "~/.claude";
  return h.expandUser(own ?? fallback, r.home);
};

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
    note: st.history.kind === "skip" ? st.history.note : undefined,
  };
  const finalEvidence = () => evidence?.(true) ?? [];
  if (unsaved) return discovery.renderProbe(dry, dry.emits, finalEvidence(), options);
  if (evidence !== undefined && dry.bytes === undefined && st.acts.length === 0)
    return discovery.renderProbe(dry, dry.emits, evidence(), options);
  const txOpts: tx.AssetsTransactionOptions = {
    ...o,
    argv: rerun,
    create: st.p.init,
    durability: st.existed && preference(st.a, "daemon.durability") === "on",
    ops: st.ops,
  };
  let out = dry;
  try {
    tx.editAssetsTransaction(
      st.raw,
      ({ bytes, exists }) => {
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
  if (!flushSamples(st, emits, o?.onQuotaSamples))
    return res.handled(1, [
      `action: assets saved but quota history changed; rerun ${rerun.map(h.shellQuote).join(" ")}`,
    ]);
  return discovery.renderProbe(out, emits, finalEvidence(), options);
}

function readProbeAssets(
  raw: string,
  ops: tx.AssetsFileOps,
  init: boolean,
  requireExisting: boolean,
): string | undefined {
  try {
    if (requireExisting) return dec(defaults.readCapabilityAssets(raw));
    const real = tx.resolveAssetsTarget(raw, ops);
    const snap = ops.readFile(real);
    if (init || snap !== undefined) h.checkProbeAccess(real);
    return snap === undefined ? undefined : dec(snap.bytes);
  } catch {
    res.deferNow("assets");
  }
}

function loadPreflight(p: h.ParsedLiveProbe, o?: LiveProbeOptions) {
  const { env, home, cwd } = h.liveCaller(o);
  const harness = h.detectHarness(env, p.discovery.kind === "capabilities");
  const targeted =
    p.capabilities || p.init || p.provider !== undefined || p.discovery.pairs !== undefined;
  if (!targeted && cwd !== process.cwd()) res.deferNow("live probe cwd");
  const clock = h.parseLiveProbeNow(p.now, env);
  const ops: tx.AssetsFileOps = { ...tx.nodeAssetsFileOps(), ...o?.ops };
  const given = p.assets ?? assetsPath(env, home);
  const readPath = p.capabilities ? h.capabilityPath : h.callerPath;
  const raw = readPath(cwd, given);
  const ledger = p.ledger === undefined ? undefined : readPath(cwd, p.ledger);
  const catalog = p.catalog === undefined ? undefined : h.catalogPathFromCwd(cwd, p.catalog);
  const kind = p.capabilities ? p.discovery.kind : undefined;
  const snapshot = readProbeAssets(raw, ops, p.init, kind === "omitted");
  const loadedCatalog = defaults.loadCatalogOrEmpty(catalog, raw, snapshot !== undefined || p.init);
  if (loadedCatalog === undefined) res.deferNow("catalog");
  const doc = h.probeDocument(snapshot, harness);
  defaults.checkCapabilityConfiguration(kind, doc.a, { env, home, cwd, raw, ledger });
  return {
    env,
    home,
    cwd,
    harness,
    given,
    targeted,
    p: { ...p, ledger, catalog },
    catalog: loadedCatalog,
    clock,
    nowIso: clock.iso,
    now: clock.now,
    ops,
    raw,
    ...doc,
  };
}

export function runLiveProbeCommand(
  argv: readonly string[],
  options?: LiveProbeOptions,
  parsed?: h.ParsedLiveProbe,
): res.CommandResult {
  return res.guarded(() => {
    const pre = loadPreflight(
      parsed ?? h.parseLiveProbeArgv(argv, options?.cwd ?? process.cwd()),
      options,
    );
    const { env, p, now, raw, preText, existed, a } = pre;
    const { ps, targets } = discovery.resolveTargets(pre, listP(a), options);
    const fast = checkDefer(a, ps, pre, existed);
    const samplable = targets.filter((x) => h.inferProbe(x) !== undefined);
    const refreshed = prepareRefresh(preText, a, pre, fast, ps, samplable);
    const initial: Ctx = { ...pre, acts: [], history: { kind: "none" }, refresh: refreshed };
    // Admit both the observation edit and the read-only report before sampling or locking assets.
    const preview = applyPlan(pre, initial, refreshed);
    const pending = () => samplable.length > 0 || preview.bytes !== undefined;
    const evidence = p.capabilities
      ? defaults.planProbeEvidence(ledgerPath(pre), pre, pending)
      : undefined;
    const ttl = preference(a, "usage_cache_ttl_seconds");
    const cacheTtl = typeof ttl === "number" && Number.isFinite(ttl) && ttl >= 0 ? ttl : 300;
    const cacheDir = join(dirname(resolve(raw)), "usage-cache");
    const samplers =
      options?.samplers ??
      defaults.defaultSamplers(env, raw, existed || p.init, pre.targeted, p.catalog);
    const local = pre.targeted
      ? h.localSamplers(samplers, pre.cwd, claudeDirOf(pre), pre.ops)
      : samplers;
    const { acts, samples } = h.sampleTargets(
      targets,
      { cacheDir, fresh: p.fresh, cacheTtl, cwd: pre.cwd },
      now,
      local,
    );
    const st: Ctx = { ...initial, acts, history: planQuotaHistory(pre, samples) };
    const rerun = options?.rerunArgv ?? ["orch.py", "probe", ...argv];
    const dry = acts.length === 0 ? preview : applyPlan(pre, st, refreshed, refreshed, rerun);
    if (st.history.kind === "append" && !options?.onQuotaSamples)
      defaults.preflightQuotaSamples(st.history.ledger, samples, pre.nowIso, st.history.min, env);
    return commitLive(st, dry, rerun, options, evidence);
  });
}
