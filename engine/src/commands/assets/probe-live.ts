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
  h.checkFollowups(a, r.harness, r.p.available !== undefined, true);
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
  // Check the follow-up edit before sampling can write the usage cache.
  h.stampUndated(next.join("\n"), a, st.nowIso);
  return { next, approvals: approvals.notices, expired, fast };
}

function applyLockedPlan(base: string | undefined, st: Ctx) {
  const doc = h.probeDocument(base, st.harness);
  if (doc.existed !== st.existed) res.deferNow("existence changed");
  const sampled = st.acts.flatMap(({ pid }) => (pid === undefined ? [] : [pid]));
  const unchanged = h.probeSaveRows(st, doc, sampled);
  const { a, providerIds } = doc;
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
) {
  checkSamplePreferences(a, base, st);
  const { next, fast } = refreshed;
  const emits = [...initial.approvals, ...initial.expired].map(compactEmit);
  const m = mergeActs(next, st, emits);
  emits.push(
    ...refreshed.approvals.filter((text) => !initial.approvals.includes(text)).map(compactEmit),
  );
  const body = exists
    ? pe.finalizeAssetsText(splitLines(base ?? ""), m.next)
    : (pe.finalizeAssetsText([], m.next) ?? "");
  const merged = body ?? base ?? "";
  const text = h.stampUndated(merged, a, st.nowIso);
  // Python reads the grants again from the assets it just wrote.
  const updated =
    st.p.available === undefined && !fast.length ? a : h.admitProbe(text, st.harness).a;
  return {
    bytes: body === undefined && text === merged ? undefined : Buffer.from(bom + text, "utf8"),
    emits,
    fastTier: defaults.fastTierReport(fast, updated, st.now.ms),
    summary: discovery.probeFollowups(updated, st),
    tally: m.tally,
    worst: m.worst,
  };
}

function sampleMinutes(a: YamlMap): number {
  const m = preference(a, "ledger.quota_sample_min_minutes");
  return typeof m === "number" && Number.isInteger(m) && m >= 0 ? m : 15;
}

function planQuotaHistory(st: Pre, samples: Rows): QuotaHistory {
  if (samples.length === 0 || (!st.existed && !st.p.init)) return { kind: "none" };
  const note = defaults.fixedClockWriteNote(st.p, st.env);
  if (note !== undefined) return { kind: "skip", note };
  return {
    kind: "append",
    ledger: st.p.ledger ?? join(dirname(resolve(st.raw)), "ledger.jsonl"),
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
  argv: readonly string[],
  o?: LiveProbeOptions,
): res.CommandResult {
  if (!st.existed && !st.p.init) {
    const note = `[note] no assets file at ${st.given}: probing with defaults without saving (pass --init to create it)`;
    return res.handled(dry.worst, [
      note,
      ...h.formatProbeOutput(dry.emits, st.p.full),
      ...dry.summary.lines,
      ...defaults.fastTierLines(
        dry.fastTier,
        discovery.decision(dry.tally, true, dry.summary),
        st.p.full,
      ),
    ]);
  }
  const rerun = o?.rerunArgv ?? ["orch.py", "probe", ...argv];
  const txOpts: tx.AssetsTransactionOptions = {
    argv: rerun,
    create: st.p.init,
    durability: st.existed && preference(st.a, "daemon.durability") === "on",
    ops: { ...st.ops },
    ...(o?.wait === undefined ? {} : { wait: o.wait }),
    ...(o?.nowMs === undefined ? {} : { nowMs: o.nowMs }),
    ...(o?.hooks === undefined ? {} : { hooks: o.hooks }),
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
  return res.handled(out.worst, [
    ...(st.history.kind === "skip" ? [st.history.note] : []),
    ...h.formatProbeOutput(emits, st.p.full),
    ...out.summary.lines,
    ...defaults.fastTierLines(
      out.fastTier,
      discovery.decision(out.tally, false, out.summary),
      st.p.full,
    ),
  ]);
}

function readProbeAssets(raw: string, ops: tx.AssetsFileOps, init: boolean): string | undefined {
  try {
    const real = tx.resolveAssetsTarget(raw, ops);
    const snap = ops.readFile(real);
    if (init || snap !== undefined) h.checkProbeAccess(real);
    return snap === undefined ? undefined : dec(snap.bytes);
  } catch {
    res.deferNow("assets");
  }
}

const loadCatalog = (c: string | undefined, r: string, s: boolean) =>
  defaults.loadCatalogOrEmpty(c, r, s) ?? res.deferNow("catalog");

function loadPreflight(p: h.ParsedLiveProbe, o?: LiveProbeOptions) {
  const source = o?.env ?? process.env;
  const home = o?.home ?? source.HOME;
  if (!h.has(home)) res.deferNow("missing HOME");
  const env: h.Env = o?.home === undefined ? source : { ...source, HOME: o.home };
  const harness = h.detectHarness(env);
  const cwd = o?.cwd ?? process.cwd();
  const targeted = p.init || p.provider !== undefined || p.available !== undefined;
  if (!targeted && cwd !== process.cwd()) res.deferNow("live probe cwd");
  const { iso: nowIso, now } = h.parseLiveProbeNow(p.now, env);
  const ops: tx.AssetsFileOps = { ...tx.nodeAssetsFileOps(), ...o?.ops };
  const given = p.assets ?? assetsPath(env, home);
  const raw = h.callerPath(cwd, given);
  const ledger = p.ledger === undefined ? undefined : h.callerPath(cwd, p.ledger);
  const catalog = p.catalog === undefined ? undefined : h.catalogPathFromCwd(cwd, p.catalog);
  const snapshot = readProbeAssets(raw, ops, p.init);
  const loadedCatalog = loadCatalog(catalog, raw, snapshot !== undefined || p.init);
  return {
    env,
    home,
    cwd,
    harness,
    given,
    targeted,
    p: { ...p, ledger, catalog },
    catalog: loadedCatalog,
    nowIso,
    now,
    ops,
    raw,
    ...h.probeDocument(snapshot, harness),
  };
}

/** Run AC-16d3a live `probe` + `probe --init` under lock K with Check #62/#65 invariants. */
export function runLiveProbeCommand(
  argv: readonly string[],
  options?: LiveProbeOptions,
  parsed?: h.ParsedLiveProbe,
): res.CommandResult {
  return res.guarded(() => {
    const pre = loadPreflight(parsed ?? h.parseLiveProbeArgv(argv), options);
    const { env, p, now, raw, preText, existed, a } = pre;
    const { ps, targets } = discovery.resolveTargets(pre, listP(a), options);
    const fast = checkDefer(a, ps, pre, existed);
    const refreshed = prepareRefresh(
      preText,
      a,
      pre,
      fast,
      ps,
      targets.filter((x) => h.inferProbe(x) !== undefined),
    );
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
    const history = planQuotaHistory(pre, samples);
    const st: Ctx = { ...pre, acts, history, refresh: refreshed };
    const dry = applyPlan(pre, st, refreshed);
    if (history.kind === "append" && !options?.onQuotaSamples)
      defaults.preflightQuotaSamples(history.ledger, history.samples, pre.nowIso, history.min, env);
    return commitLive(st, dry, argv, options);
  });
}
