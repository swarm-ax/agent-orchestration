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
type Ctx = Pre & { samples: Rows; acts: readonly h.SampleAct[] };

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

function badGroup(g: YamlValue): boolean {
  if (!h.isMap(g)) return false;
  const [nm, pct, ms] = [g.get("name"), g.get("used_percent"), g.get("models")];
  if (nm !== undefined && nm !== null && typeof nm !== "string") return true;
  if (!h.has(typeof nm === "string" ? nm : undefined)) return false;
  const badP =
    pct !== undefined && pct !== null && (typeof pct !== "number" || !Number.isFinite(pct));
  return badP || (Array.isArray(ms) && ms.some((m) => typeof m !== "string"));
}

type Extra = readonly (readonly [string, "codex" | "claude"])[];
const HOMES = [
  ["config_dir", "settings.json", "claude"],
  ["codex_home", "config.toml", "codex"],
] as const;

// A pool's own account directory holds a fast-tier default too.
function accountConfigs(a: YamlMap, r: Pre): Extra {
  const extra: [string, "codex" | "claude"][] = [];
  for (const p of listP(a)) {
    const c = p.get("probe");
    if (!h.isMap(c)) continue;
    for (const [key, file, backend] of HOMES) {
      if (!c.has(key)) continue;
      const dir = c.get(key);
      if (typeof dir !== "string") res.deferNow("probe home");
      if (h.has(dir))
        extra.push([join(h.callerPath(r.cwd, h.expandUser(dir, r.home)), file), backend]);
    }
  }
  return extra;
}

function checkDefer(a: YamlMap, ps: readonly YamlMap[], r: Pre, existed: boolean): void {
  h.checkFollowups(a, r.harness, r.p.available !== undefined, true);
  if (existed) {
    for (const p of ps) {
      const gs = p.get("groups");
      if (Array.isArray(gs) && gs.some(badGroup)) res.deferNow("bad group");
    }
  }
  checkFastTier(r, existed ? accountConfigs(a, r) : []);
}

function checkFastTier(r: Pre, extra: Extra) {
  const cx = h.expandUser(h.has(r.env.CODEX_HOME) ? r.env.CODEX_HOME : "~/.codex", r.home);
  const cl = h.expandUser(
    h.has(r.env.CLAUDE_CONFIG_DIR) ? r.env.CLAUDE_CONFIG_DIR : "~/.claude",
    r.home,
  );
  const checks: readonly (readonly [string, "codex" | "claude"])[] = [
    [join(h.callerPath(r.cwd, cx), "config.toml"), "codex"],
    [join(h.callerPath(r.cwd, cl), "settings.json"), "claude"],
    ...extra,
  ];
  for (const [f, backend] of checks) {
    try {
      if (
        r.ops.lstat(f) !== undefined &&
        ((r.p.catalog !== undefined && r.catalog?.has("quirks") === true) ||
          defaults.hasFastTierDefault(f, backend, r.raw))
      )
        res.deferNow("fast-tier");
    } catch {
      res.deferNow("fast-tier");
    }
  }
}

function mergeActs(nextIn: string[], st: Ctx, a: YamlMap, emits: h.ProbeEmit[]) {
  const threshold = preferenceNumber(a, "low_threshold", 85);
  const exhaustedThreshold = preferenceNumber(a, "exhausted_threshold", 98);
  const byId = new Map<string, YamlMap>();
  const admitted = h.admitProbe(nextIn.join("\n"), st.harness);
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
  if (st.samples.length && (st.existed || st.p.init)) {
    const layout = preference(a, "ledger.layout");
    if (layout !== undefined && layout !== "single") res.deferNow("quota ledger layout");
    if (!defaults.supportsRotation(preference(a, "ledger.rotate_bytes"), base ?? ""))
      res.deferNow("quota ledger rotation");
    if (sampleMinutes(a) !== sampleMinutes(st.a)) res.deferNow("quota sampling interval changed");
  }
}

function refreshApprovals(base: string | undefined, a: YamlMap, st: Pre) {
  const opts = st.catalog === undefined ? undefined : { catalog: st.catalog };
  const approvals = h.planProbeApprovals(a, st.raw, st.now.ms, opts);
  const lines = approvals.apply(pe.prepareAssetsLines(base, st.nowIso), st.nowIso);
  return { lines, notices: approvals.notices };
}

function applyPlan(
  base: string | undefined,
  exists: boolean,
  st: Ctx,
  prepared?: ReturnType<typeof refreshApprovals>,
) {
  if (exists !== st.existed) res.deferNow("existence changed");
  const a = exists ? h.admitProbe(base ?? "", st.harness) : new Map<string, YamlValue>();
  checkSamplePreferences(a, base, st);
  const ps = discovery.visible(a, listP(a), st);
  if (exists) checkDefer(a, ps, st, true);
  const refreshed = prepared ?? refreshApprovals(exists ? base : undefined, a, st);
  let next = refreshed.lines;
  const clr = [...refreshed.notices];
  if (exists)
    for (const p of ps) {
      const id = h.strOf(p, "id");
      if (h.has(id))
        next = h.clearProvider(next, p, id, {
          now: st.now,
          nowIso: st.nowIso,
          emits: clr,
          admitted: a,
        });
    }
  const emits: h.ProbeEmit[] = clr.map((text): h.ProbeEmit => ({ text, compact: true }));
  const m = mergeActs(next, st, a, emits);
  const body = exists
    ? pe.finalizeAssetsText(splitLines(base ?? ""), m.next)
    : (pe.finalizeAssetsText([], m.next) ?? "");
  const merged = body ?? base ?? "";
  const text = h.stampUndated(merged, a, st.nowIso);
  return {
    bytes: body === undefined && text === merged ? undefined : Buffer.from(text, "utf8"),
    emits,
    summary: discovery.probeFollowups(
      st.p.available === undefined ? a : h.admitProbe(text, st.harness),
      st,
    ),
    tally: m.tally,
    worst: m.worst,
  };
}

const ledgerPath = (st: Pre) => st.p.ledger ?? join(dirname(resolve(st.raw)), "ledger.jsonl");

function sampleMinutes(a: YamlMap): number {
  const m = preference(a, "ledger.quota_sample_min_minutes");
  return typeof m === "number" && Number.isInteger(m) && m >= 0 ? m : 15;
}

function flushSamples(st: Ctx, emits: h.ProbeEmit[], sink?: QuotaSampleSink): boolean {
  const { samples } = st;
  if (samples.length === 0) return true;
  const min = sampleMinutes(st.a);
  try {
    const ledger = ledgerPath(st);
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
  unsaved: () => void = () => {},
): res.CommandResult {
  if (!st.existed && !st.p.init) {
    const note = `[note] no assets file at ${st.given}: probing with defaults without saving (pass --init to create it)`;
    return res.handled(dry.worst, [
      note,
      ...h.formatProbeOutput(dry.emits, st.p.full),
      ...dry.summary.lines,
      discovery.decision(dry.tally, true, dry.summary),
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
        out = exists === st.existed && base === st.preText ? dry : applyPlan(base, exists, st);
        return out.bytes;
      },
      txOpts,
    );
  } catch (err) {
    unsaved();
    if (res.deferralReason(err) !== undefined || err instanceof AssetsTargetError)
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
    ...h.formatProbeOutput(emits, st.p.full),
    ...out.summary.lines,
    discovery.decision(out.tally, false, out.summary),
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
  c === undefined ? undefined : (defaults.loadCatalogOrEmpty(c, r, s) ?? res.deferNow("catalog"));

function loadPreflight(argv: readonly string[], o?: LiveProbeOptions) {
  const source = o?.env ?? process.env;
  const home = o?.home ?? source.HOME;
  if (!h.has(home)) res.deferNow("missing HOME");
  const env: h.Env = o?.home === undefined ? source : { ...source, HOME: o.home };
  const harness = h.detectHarness(env);
  const p = h.parseLiveProbeArgv(argv);
  const cwd = o?.cwd ?? process.cwd();
  const targeted = p.init || p.provider !== undefined || p.available !== undefined;
  if (!targeted && cwd !== process.cwd()) res.deferNow("live probe cwd");
  const { iso: nowIso, now } = h.parseLiveProbeNow(p.now, env);
  const ops: tx.AssetsFileOps = { ...tx.nodeAssetsFileOps(), ...o?.ops };
  const given = p.assets ?? assetsPath(env, home);
  const raw = h.callerPath(cwd, given);
  const ledger = p.ledger === undefined ? undefined : h.callerPath(cwd, p.ledger);
  const catalog = p.catalog === undefined ? undefined : h.catalogPathFromCwd(cwd, p.catalog);
  const preText = readProbeAssets(raw, ops, p.init);
  const loadedCatalog = loadCatalog(catalog, raw, preText !== undefined || p.init);
  const a = preText === undefined ? new Map<string, YamlValue>() : h.admitProbe(preText, harness);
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
    preText,
    existed: preText !== undefined,
    a,
  };
}

function sampleProbe(argv: readonly string[], options?: LiveProbeOptions) {
  const pre = loadPreflight(argv, options);
  const { env, p, now, raw, preText, existed, a } = pre;
  const { ps, targets } = discovery.resolveTargets(pre, listP(a), options);
  checkDefer(a, ps, pre, existed);
  const refreshed = refreshApprovals(preText, a, pre);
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
  const skipL =
    p.now !== undefined &&
    p.ledger === undefined &&
    p.assets === undefined &&
    !h.has(env.AGENT_ORCHESTRATION_ASSETS);
  const st: Ctx = { ...pre, acts, samples };
  const dry = applyPlan(preText, existed, st, refreshed);
  if (samples.length > 0 && (existed || p.init)) {
    if (skipL) res.deferNow("quota ledger");
    if (!options?.onQuotaSamples)
      defaults.preflightQuotaSamples(ledgerPath(pre), samples, pre.nowIso, sampleMinutes(a), env);
  }
  return { st, dry };
}

/** Run AC-16d3a live `probe` + `probe --init` under lock K with Check #62/#65 invariants. */
export function runLiveProbeCommand(
  argv: readonly string[],
  options?: LiveProbeOptions,
): res.CommandResult {
  return res.guarded(() => {
    const { st, dry } = sampleProbe(argv, options);
    return commitLive(st, dry, argv, options);
  });
}

/**
 * A probe split at its write, for a caller that must decide its own result first. Sampling has
 * run and may have filled the usage cache; the assets and the quota history are untouched.
 * Deferrals are thrown. `commit` returns false when the assets could not be saved.
 */
export function prepareLiveProbe(argv: readonly string[], options?: LiveProbeOptions) {
  const { st, dry } = sampleProbe(argv, options);
  return {
    exitCode: dry.worst,
    assetsText: dry.bytes?.toString("utf8") ?? st.preText ?? "",
    commit: (): boolean => {
      let saved = true;
      const result = res.guarded(() =>
        commitLive(st, dry, argv, options, () => {
          saved = false;
        }),
      );
      return saved && result.status === "handled";
    },
  };
}
