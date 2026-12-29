import { dirname, join, resolve } from "node:path";

import { assetsPath, preference } from "../../core/assets.ts";
import { splitLines, type YamlMap } from "../../core/yaml.ts";
import * as res from "../shared/result.ts";
import * as discovery from "./probe-available.ts";
import * as h from "./probe-live-args.ts";
import * as defaults from "./probe-live-defaults.ts";
import {
  probeWriter,
  sampleBatch,
  listP,
  mergeActs,
  type ProbeTarget,
} from "./probe-persistence.ts";
import * as pe from "./provider-edit.ts";
import * as tx from "./transaction.ts";

export type { QuotaSampleSink } from "./probe-sample-sink.ts";
export type LiveProbeOptions = h.StatusCommandOptions &
  Partial<h.EnvProbes> & {
    readonly cwd?: string;
    readonly bridgedAvailability?: h.BridgeAvailability;
    readonly samplers?: h.ProbeSamplers;
    readonly onQuotaSamples?: defaults.QuotaSampleSink;
  };
type Pre = ReturnType<typeof loadPreflight>;

type Refresh = ReturnType<typeof prepareRefresh>;
export type ProbeContext = Pre &
  ReturnType<typeof defaults.collectProbeResults> & {
    history: ReturnType<typeof defaults.planQuotaHistory>;
    refresh: Refresh;
  };

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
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

function approvalPlan(a: YamlMap, st: Pre, fast: defaults.FastTierDefault[]) {
  const kept = new Set(fast.map((d) => defaults.resolvePoolId(a, d.provider)));
  return h.planProbeApprovals(a, st.catalog, st.clock, (target) =>
    kept.has(defaults.resolvePoolId(a, target)),
  );
}

function prepareRefresh(
  base: string | undefined,
  a: YamlMap,
  st: Pre,
  fast: defaults.FastTierDefault[],
  ps: readonly YamlMap[],
  targets: readonly YamlMap[],
) {
  const grants = approvalPlan(a, st, fast);
  const lines = grants.apply(pe.prepareAssetsLines(base, st.nowIso, { probe: true }));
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
  const expiry = next;
  const body = next.join("\n");
  const text = h.stampUndated(body, h.checkFollowups(a), st.clock.seconds);
  if (text !== body) next = splitLines(text);
  const assets = h.admitProbe(text, st.harness).a;
  return { next, expiry, grants, approvals: grants.notices, expired, fast, assets };
}

const compactEmit = (text: string): h.ProbeEmit => ({ text, compact: true });

function applyPlan(
  { preText: base, existed: exists, bom }: ReturnType<typeof h.probeDocument>,
  st: ProbeContext,
  refreshed: Refresh,
  {
    summary,
    rerun,
  }: {
    summary?: ReturnType<typeof discovery.probeFollowups>;
    rerun?: readonly string[];
  } = {},
) {
  const { next, fast, assets } = refreshed;
  const emits = [...refreshed.approvals, ...refreshed.expired].map(compactEmit);
  const m = mergeActs(refreshed, st, emits);
  m.next = refreshed.grants.bind(m.next, st.observed, emits);
  const body = exists
    ? pe.finalizeAssetsText(splitLines(base ?? ""), m.next)
    : (pe.finalizeAssetsText([], m.next) ?? "");
  const needsView =
    fast.length > 0 || st.harness === undefined || st.p.discovery.pairs !== undefined;
  const updated =
    body !== undefined && m.next !== next && needsView ? h.probeEditView(body, st.harness) : assets;
  return {
    bytes: body === undefined ? undefined : Buffer.from(bom + body, "utf8"),
    emits,
    fastTier: defaults.fastTierReport(fast, updated, st.now.ms),
    summary:
      (m.next === next ? summary : undefined) ?? discovery.probeFollowups(updated, st, rerun),
    tally: m.tally,
    worst: m.worst,
  };
}

const claudeDirOf = (r: Pre) => (configured: unknown) => {
  const own = typeof configured === "string" && configured !== "" ? configured : undefined;
  const fallback = h.has(r.env.CLAUDE_CONFIG_DIR) ? r.env.CLAUDE_CONFIG_DIR : "~/.claude";
  return h.expandUser(own ?? fallback, r.home);
};

function persistBatch(
  st: ProbeContext,
  plans: readonly ProbeTarget[],
  rerun: readonly string[],
  mark: (phase: string) => void,
  o?: LiveProbeOptions,
  evidence?: ReturnType<typeof defaults.planProbeEvidence>,
) {
  const publish = probeWriter(
    st,
    rerun,
    (doc, previous, observed, unchanged) => {
      const visible = discovery.visible(doc.a, listP(doc.a), {
        ...st,
        providerIds: doc.providerIds,
      });
      const changedGroups = h.groupsToRecheck(visible, listP(previous.a), observed);
      checkDefer(doc.a, changedGroups, st, doc.existed, st.refresh.fast);
      const r = prepareRefresh(doc.preText, doc.a, st, st.refresh.fast, [], []);
      if (st.refresh.grants.resets || r.grants.resets)
        h.checkResetInputs(previous, doc, observed, unchanged);
    },
    o,
  );
  const pending = new Set(
    plans.flatMap((t) =>
      t.kind === "live" ? [t.pid] : t.sample.kind === "verified" ? [t.sample.pid] : [],
    ),
  );
  mark("saving assets");
  const { value: first, doc: baseline } = publish([...pending], st.observed, (doc) => {
    const visible = discovery.visible(doc.a, listP(doc.a), { ...st, providerIds: doc.providerIds });
    const fast = checkDefer(doc.a, visible, st, doc.existed, st.refresh.fast);
    const r =
      doc.snapshot === st.snapshot
        ? st.refresh
        : prepareRefresh(
            doc.preText,
            doc.a,
            st,
            fast,
            visible,
            visible.filter((p) => pending.has(h.strOf(p, "id") ?? "")),
          );
    return { next: r.expiry, notes: [...r.approvals, ...r.expired].map(compactEmit) };
  });
  const emits = first.notes;
  const { worst, tally, rows, observed } = sampleBatch(st, plans, publish, baseline, emits, mark);
  if (!defaults.flushSamples({ history: st.history, rows }, emits))
    return res.handled(1, [
      `action: assets saved but quota history changed; rerun ${rerun.map(h.shellQuote).join(" ")}`,
    ]);
  const noTargets: string[] = [];
  const bound = publish(noTargets, observed, (doc) => {
    const grants = approvalPlan(doc.a, st, st.refresh.fast);
    const notes = grants.notices.map(compactEmit);
    const current = splitLines(doc.preText ?? "");
    const next = notes.length ? grants.apply(current) : current;
    return { next: grants.bind(next, observed, notes), notes };
  });
  emits.push(...bound.value.notes);
  let lines: string[] = [];
  if (evidence !== undefined) {
    mark("reading capability evidence");
    lines = evidence(true);
    mark("saving assets");
  }
  const { doc } =
    bound.doc.preText === undefined || !h.checkFollowups(bound.doc.a).length
      ? bound
      : publish(noTargets, observed, (current) => ({
          next: splitLines(
            h.stampUndated(current.preText ?? "", h.checkFollowups(current.a), st.clock.seconds),
          ),
          notes: [],
        }));
  const summary = discovery.probeFollowups(doc.a, st, rerun);
  const fastTier = defaults.fastTierReport(st.refresh.fast, doc.a, st.now.ms);
  return discovery.renderProbe({ summary, fastTier, worst, tally }, emits, lines, {
    full: st.p.full,
    given: st.given,
    unsaved: false,
    note: rows.length && st.history.kind === "skip" ? st.history.note : undefined,
  });
}

function readProbeAssets(
  raw: string,
  real: string,
  ops: tx.AssetsFileOps,
  init: boolean,
  requireExisting: boolean,
): string | undefined {
  try {
    if (requireExisting) return dec(defaults.readCapabilityAssets(raw));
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
  const real = h.resolveProbeTarget(raw, ops, "assets");
  const missing = !p.capabilities && h.missingDotAssets(cwd, given, p.init);
  const text = missing ? undefined : readProbeAssets(raw, real, ops, p.init, kind === "omitted");
  const loadedCatalog = defaults.loadCatalogOrEmpty(catalog, raw, text !== undefined || p.init);
  if (loadedCatalog === undefined) res.deferNow("catalog");
  const doc = h.probeDocument(text, harness);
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
    real,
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
    const { env, p, raw, preText, existed, a } = pre;
    const { ps, targets } = discovery.resolveTargets(pre, listP(a), options);
    const fast = checkDefer(a, ps, pre, existed);
    const samplable = targets.filter((x) => h.inferProbe(x) !== undefined);
    const refreshed = prepareRefresh(preText, a, pre, fast, ps, samplable);
    // Check active host pauses before a readout can make a follow-up ready.
    const summary = discovery.probeFollowups(refreshed.assets, { ...pre, admitHostPauses: true });
    const initial = { ...pre, history: { kind: "none" } as const, refresh: refreshed };
    const pending = () =>
      refreshed.grants.resets ||
      samplable.length > 0 ||
      preText === undefined ||
      pe.finalizeAssetsText(splitLines(preText), refreshed.next) !== undefined;
    const evidence = p.capabilities
      ? defaults.planProbeEvidence(defaults.ledgerPath(pre), pre, pending)
      : undefined;
    const ttl = preference(a, "usage_cache_ttl_seconds");
    const cacheTtl = typeof ttl === "number" && Number.isFinite(ttl) && ttl >= 0 ? ttl : 300;
    const cacheDir = join(dirname(resolve(raw)), "usage-cache");
    const samplers = options?.samplers ?? defaults.defaultSamplers(env);
    const local = pre.targeted
      ? h.localSamplers(samplers, pre.cwd, claudeDirOf(pre), pre.ops)
      : samplers;
    const plans = defaults.prepareTargets(
      targets,
      { ...pre, cacheDir, fresh: p.fresh, cacheTtl },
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
        const state = { ...initial, ...known, history };
        const unsaved = !existed && !p.init;
        const inert =
          !live && evidence !== undefined && dry.bytes === undefined && known.acts.length === 0;
        if (!unsaved && !inert) return persistBatch(state, plans, rerun, mark, options, evidence);
        const out = live
          ? applyPlan(
              pre,
              {
                ...state,
                ...defaults.collectProbeResults(
                  plans.map((t) => (t.kind === "local" ? t.sample : t.run())),
                ),
              },
              refreshed,
              { rerun },
            )
          : dry;
        let lines: string[] = [];
        if (evidence !== undefined) {
          if (unsaved) mark("reading capability evidence");
          lines = evidence(unsaved);
        }
        return discovery.renderProbe(out, out.emits, lines, {
          full: p.full,
          given: pre.given,
          unsaved,
          note: undefined,
        });
      })
      .execute();
  });
}
