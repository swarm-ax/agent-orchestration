// Top-level live `probe` runner + `probe --init` under lock K (AC-16d3a, #618).
import { dirname, join, resolve } from "node:path";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { assetsPath, preference, preferenceNumber } from "../../core/assets.ts";
import { splitLines, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import * as res from "../shared/result.ts";
import { AssetsContentionError, AssetsTargetError } from "./lock.ts";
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
const TALLY = ["ok", "low", "exhausted", "unverified"] as const;
const listP = (a: YamlMap) =>
  Array.isArray(a.get("providers")) ? (a.get("providers") as YamlValue[]).filter(h.isMap) : [];
const dec = (b: Buffer): string => {
  try {
    return UTF8.decode(b);
  } catch {
    res.deferNow("utf8");
  }
};
const arrLen = (v: YamlValue | undefined) => Array.isArray(v) && v.length > 0;

function badGroup(g: YamlValue): boolean {
  if (!h.isMap(g)) return false;
  const [nm, pct, ms] = [g.get("name"), g.get("used_percent"), g.get("models")];
  if (nm !== undefined && nm !== null && typeof nm !== "string") return true;
  if (!h.has(typeof nm === "string" ? nm : undefined)) return false;
  const badP =
    pct !== undefined && pct !== null && (typeof pct !== "number" || !Number.isFinite(pct));
  return badP || (Array.isArray(ms) && ms.some((m) => typeof m !== "string"));
}

function checkDefer(a: YamlMap, ps: readonly YamlMap[], r: Pre, existed: boolean): void {
  const pr = a.get("preferences");
  const hasApp =
    h.isMap(pr) && (arrLen(pr.get("approved_emergency")) || arrLen(pr.get("approved_fast")));
  if (hasApp || arrLen(a.get("followups"))) res.deferNow("defer");
  if (existed) {
    for (const p of ps) {
      const [c, gs] = [p.get("probe"), p.get("groups")];
      if (h.isMap(c) && (c.has("codex_home") || c.has("config_dir"))) res.deferNow("probe home");
      if (Array.isArray(gs) && gs.some(badGroup)) res.deferNow("bad group");
    }
  }
  const cx = join(
    h.expandUser(h.has(r.env.CODEX_HOME) ? r.env.CODEX_HOME : "~/.codex", r.home),
    "config.toml",
  );
  const cl = join(
    h.expandUser(h.has(r.env.CLAUDE_CONFIG_DIR) ? r.env.CLAUDE_CONFIG_DIR : "~/.claude", r.home),
    "settings.json",
  );
  for (const f of [cx, cl]) {
    try {
      if (r.ops.lstat(f) !== undefined) res.deferNow("fast-tier");
    } catch {
      res.deferNow("fast-tier");
    }
  }
}

function mergeActs(nextIn: string[], st: Ctx, a: YamlMap, emits: h.ProbeEmit[]) {
  const threshold = preferenceNumber(a, "low_threshold", 85);
  const exhaustedThreshold = preferenceNumber(a, "exhausted_threshold", 98);
  const byId = new Map<string, YamlMap>();
  for (const p of listP(h.admitAssetsMapping(nextIn.join("\n")))) {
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
    next = pe.editProviderLines(next, act.pid, m.fields as pe.ProviderFields, st.nowIso, m.clear);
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

function applyPlan(base: string | undefined, exists: boolean, st: Ctx) {
  if (exists !== st.existed) res.deferNow("existence changed");
  const a = exists ? h.admitAssetsMapping(base ?? "") : new Map<string, YamlValue>();
  checkSamplePreferences(a, base, st);
  const ps = listP(a);
  if (exists) checkDefer(a, ps, st, true);
  let next = pe.prepareAssetsLines(exists ? base : undefined, st.nowIso);
  const clr: string[] = [];
  if (exists)
    for (const p of ps) {
      const id = h.strOf(p, "id");
      if (h.has(id))
        next = h.clearProvider(next, p, id, { now: st.now, nowIso: st.nowIso, emits: clr });
    }
  const emits: h.ProbeEmit[] = clr.map((text): h.ProbeEmit => ({ text, compact: true }));
  const m = mergeActs(next, st, a, emits);
  const body = exists
    ? pe.finalizeAssetsText(splitLines(base ?? ""), m.next)
    : (pe.finalizeAssetsText([], m.next) ?? "");
  return {
    bytes: body === undefined ? undefined : Buffer.from(body, "utf8"),
    emits,
    tally: m.tally,
    worst: m.worst,
  };
}

function decision(tally: Record<string, number>, unsaved: boolean): string {
  const parts = TALLY.filter((k) => (tally[k] ?? 0) > 0).map((k) => `${String(tally[k])} ${k}`);
  const n = TALLY.reduce((acc, k) => acc + (tally[k] ?? 0), 0);
  const head =
    n > 0 ? `probed ${n} provider(s) (${parts.join(", ")}); ` : "no provider was probed; ";
  return `action: ${head}${unsaved ? "results not saved (no assets file): offer probe --init to the user, then run select" : "run select to apply them"}`;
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
    emits.push({
      text: "advisory: quota history could not be saved; restore ledger access and rerun probe",
      compact: true,
    });
  }
  return true;
}

function commitLive(
  st: Ctx,
  dry: ReturnType<typeof applyPlan>,
  argv: readonly string[],
  o?: LiveProbeOptions,
): res.CommandResult {
  if (!st.existed && !st.p.init) {
    const note = `[note] no assets file at ${st.raw}: probing with defaults without saving (pass --init to create it)`;
    return res.handled(dry.worst, [
      note,
      ...h.formatProbeOutput(dry.emits, st.p.full),
      decision(dry.tally, true),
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
      ({ bytes, exists }) => (out = applyPlan(exists ? dec(bytes) : undefined, exists, st)).bytes,
      txOpts,
    );
  } catch (err) {
    if (res.deferralReason(err) !== undefined || err instanceof AssetsTargetError)
      return res.handled(1, [
        `action: assets changed during write; rerun ${rerun.map(shellQuote).join(" ")}`,
      ]);
    if (err instanceof AssetsContentionError) return res.handled(1, [err.actionLine]);
    throw err;
  }
  const emits = [...out.emits];
  if (!flushSamples(st, emits, o?.onQuotaSamples))
    return res.handled(1, [
      `action: assets saved but quota history changed; rerun ${rerun.map(shellQuote).join(" ")}`,
    ]);
  return res.handled(out.worst, [
    ...h.formatProbeOutput(emits, st.p.full),
    decision(out.tally, false),
  ]);
}

function loadPreflight(argv: readonly string[], o?: LiveProbeOptions) {
  const source = o?.env ?? process.env;
  const home = o?.home ?? source.HOME;
  if (!h.has(home)) res.deferNow("missing HOME");
  const env: h.Env = o?.home === undefined ? source : { ...source, HOME: o.home };
  const exH = h.has(env.AGENT_ORCHESTRATION_HARNESS)
    ? h.strip(env.AGENT_ORCHESTRATION_HARNESS)
    : "";
  if (
    exH === "codex" ||
    (exH === "" && h.has(env.CODEX_THREAD_ID) && h.strip(env.CODEX_THREAD_ID) !== "")
  )
    res.deferNow("codex");
  const p = h.parseLiveProbeArgv(argv);
  const { iso: nowIso, now } = h.parseLiveProbeNow(p.now, env);
  const ops: tx.AssetsFileOps = { ...tx.nodeAssetsFileOps(), ...o?.ops };
  const raw = p.assets ?? assetsPath(env, home);
  let preText: string | undefined;
  try {
    const snap = ops.readFile(tx.resolveAssetsTarget(raw, ops));
    preText = snap === undefined ? undefined : dec(snap.bytes);
  } catch {
    res.deferNow("assets");
  }
  const a = preText === undefined ? new Map<string, YamlValue>() : h.admitAssetsMapping(preText);
  return { env, home, p, nowIso, now, ops, raw, preText, existed: preText !== undefined, a };
}

function resolveTargets(pre: Pre, o?: LiveProbeOptions) {
  const { a, env, home, existed, p } = pre;
  const fallback = defaults.environmentProbes(env);
  const probes: h.EnvProbes = {
    dirExists: o?.dirExists ?? fallback.dirExists,
    fileExists: o?.fileExists ?? fallback.fileExists,
    hasAgy: o?.hasAgy ?? fallback.hasAgy,
  };
  const ps = existed ? listP(a) : h.seedDefaultProviders(env, home, probes);
  checkDefer(a, ps, pre, existed);
  const tid = p.provider === undefined ? undefined : h.resolvePoolId(a, p.provider);
  const targets = ps.filter((x) => tid === undefined || h.strOf(x, "id") === tid);
  if (tid !== undefined && targets.length === 0) res.deferNow("missing provider");
  return targets;
}

/** Run AC-16d3a live `probe` + `probe --init` under lock K with Check #62/#65 invariants. */
export function runLiveProbeCommand(
  argv: readonly string[],
  options?: LiveProbeOptions,
): res.CommandResult {
  return res.guarded(() => {
    if (options?.cwd !== undefined && options.cwd !== process.cwd()) res.deferNow("live probe cwd");
    const pre = loadPreflight(argv, options);
    const { env, p, now, raw, preText, existed, a } = pre;
    const targets = resolveTargets(pre, options);
    const ttl = preference(a, "usage_cache_ttl_seconds");
    const cacheTtl = typeof ttl === "number" && Number.isFinite(ttl) && ttl >= 0 ? ttl : 300;
    const cacheDir = join(dirname(resolve(raw)), "usage-cache");
    const { acts, samples } = h.sampleTargets(
      targets,
      { cacheDir, fresh: p.fresh, cacheTtl },
      now,
      options?.samplers ?? defaults.defaultSamplers(env, raw, existed || p.init),
    );
    const skipL =
      p.now !== undefined &&
      p.ledger === undefined &&
      p.assets === undefined &&
      !h.has(env.AGENT_ORCHESTRATION_ASSETS);
    const st: Ctx = { ...pre, acts, samples };
    const dry = applyPlan(preText, existed, st);
    if (samples.length > 0 && (existed || p.init)) {
      if (skipL) res.deferNow("quota ledger");
      if (!options?.onQuotaSamples)
        defaults.preflightQuotaSamples(ledgerPath(pre), samples, pre.nowIso, sampleMinutes(a), env);
    }
    return commitLive(st, dry, argv, options);
  });
}
