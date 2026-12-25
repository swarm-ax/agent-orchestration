// Native `probe` write/merge path under lock K (#618 K6).
// Sampling is AC-16's slice; this handles expired-lockout clearing,
// injected account sample merges, and unseen-followup `seen_at` stamping.
import { assetsPath, preference } from "../../core/assets.ts";
import { splitLines, strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { parseTime, type Now } from "../../reviewer-selection/quota.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { admitAssetsMapping, resolvePoolId } from "./admit.ts";
import { editFollowups } from "./followups-edit.ts";
import {
  clearProvider,
  has,
  isMap,
  mergeSample,
  strOf,
  type EmitItem,
  type ProbeCtx,
  type ProbeSample,
} from "./probe-merge.ts";
import { finalizeAssetsText, prepareAssetsLines } from "./provider-edit.ts";
import { formatStatusNow, type StatusCommandOptions } from "./status.ts";
import {
  editAssetsTransaction,
  nodeAssetsFileOps,
  resolveAssetsTarget,
  type AssetsFileOps,
} from "./transaction.ts";

export type { ProbeSample } from "./probe-merge.ts";
export type ProbeCommandOptions = StatusCommandOptions & {
  readonly samples?: ReadonlyMap<string, ProbeSample>;
};
type ParsedProbe = {
  readonly assets: string | undefined;
  readonly now: string | undefined;
  readonly provider: string | undefined;
  readonly low: number | undefined;
  readonly ex: number | undefined;
  readonly full: boolean;
};
type PlannedProbe = {
  readonly bytes: Buffer | undefined;
  readonly lines: readonly string[];
  readonly worst: number;
};

const VALUED = new Set([
  "--assets",
  "--now",
  "--catalog",
  "--provider",
  "--low-threshold",
  "--exhausted-threshold",
  "--ledger",
]);
const DEFER = new Set(["--init", "--fresh", "--capabilities", "--idempotency-key", "--available"]);
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const decodeUtf8 = (bytes: Buffer): string => {
  try {
    return UTF8.decode(bytes);
  } catch {
    deferNow("assets are not valid UTF-8");
  }
};
const parseNum = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return strip(raw) !== "" && Number.isFinite(n) ? n : deferNow("invalid threshold number");
};

function parseProbeNow(
  rawNow: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): { iso: string; now: Now } {
  const iso = formatStatusNow(rawNow, env);
  const off =
    (iso.slice(-6, -5) === "-" ? -1 : 1) * (Number(iso.slice(-5, -3)) * 60 + Number(iso.slice(-2)));
  const ms = parseTime(iso, { ms: 0, offsetMinutes: off });
  if (ms === undefined) deferNow("--now is not a valid time");
  return { iso, now: { ms, offsetMinutes: off } };
}

function parseProbeArgv(argv: readonly string[]): ParsedProbe {
  const f = new Map<string, string>();
  let full = false;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i] ?? "";
    if (tok === "--") deferNow("-- needs argparse");
    if (tok === "--full") {
      if (full) deferNow("repeated flag");
      full = true;
      continue;
    }
    if (!tok.startsWith("-")) deferNow("unexpected positional argument");
    const cut = tok.indexOf("=");
    const name = cut < 0 ? tok : tok.slice(0, cut);
    if (DEFER.has(name)) deferNow(`${name} defers to Python`);
    if (!VALUED.has(name) || f.has(name)) deferNow("flag needs argparse");
    const val = cut < 0 ? argv[++i] : tok.slice(cut + 1);
    if (val === undefined || val.startsWith("-")) deferNow("flag value needs argparse");
    if ((name === "--assets" || name === "--catalog") && strip(val) === "") deferNow("empty path");
    f.set(name, val);
  }
  return {
    assets: f.get("--assets"),
    now: f.get("--now"),
    provider: f.get("--provider"),
    low: parseNum(f.get("--low-threshold")),
    ex: parseNum(f.get("--exhausted-threshold")),
    full,
  };
}

function inferKind(pool: YamlMap): string | undefined {
  if (strOf(pool, "policy") === "avoid") return undefined;
  const cfg = pool.get("probe");
  const kind = isMap(cfg) ? strOf(cfg, "kind") : undefined;
  if (has(kind)) return kind;
  if (pool.get("pay_per_use") === true) return undefined;
  const id = (strOf(pool, "id") ?? "").toLowerCase();
  return id === "antigravity" || id === "claude" || id === "codex" ? id : undefined;
}

const hasDate = (e: YamlMap): boolean =>
  ["recorded_at", "after", "seen_at"].some(
    (k) => typeof e.get(k) === "string" && strip(e.get(k) as string) !== "",
  );

function stampFollowups(text: string, assets: YamlMap, nowIso: string): string {
  const raw = assets.get("followups");
  if (!Array.isArray(raw) || !raw.some((e) => isMap(e) && !hasDate(e))) return text;
  const res = editFollowups(text, nowIso, (_a, items) => {
    items.forEach((e, i) => {
      if (!isMap(e) || hasDate(e)) return;
      const copy = new Map(e);
      copy.set("seen_at", nowIso);
      items[i] = copy;
    });
  });
  return res.status === "ok" ? (res.changed ? res.text : text) : deferNow("followups defer");
}

function txError(error: unknown): CommandResult {
  if (error instanceof Error && error.name === "AssetsContentionError")
    return handled(1, [(error as unknown as { actionLine: string }).actionLine]);
  if (error instanceof Error && error.name === "AssetsTargetError") deferNow(error.message);
  throw error;
}

function planProbe(
  bytes: Buffer,
  parsed: ParsedProbe,
  now: Now,
  nowIso: string,
  samples: ReadonlyMap<string, ProbeSample> | undefined,
): PlannedProbe {
  const text = decodeUtf8(bytes);
  const assets = admitAssetsMapping(text);
  const prefs = assets.get("preferences");
  if (
    isMap(prefs) &&
    ["approved_emergency", "approved_fast"].some((k) => {
      const v = prefs.get(k);
      return Array.isArray(v) && v.length > 0;
    })
  )
    deferNow("approval refresh defers to Python");
  const providers = Array.isArray(assets.get("providers"))
    ? (assets.get("providers") as YamlValue[]).filter(isMap)
    : [];
  const lowRaw = preference(assets, "low_threshold");
  const exRaw = preference(assets, "exhausted_threshold");
  const low = parsed.low ?? (typeof lowRaw === "number" ? lowRaw : 85);
  const ex = parsed.ex ?? (typeof exRaw === "number" ? exRaw : 98);
  const tid = parsed.provider === undefined ? undefined : resolvePoolId(assets, parsed.provider);
  const targets = providers.filter((p) => tid === undefined || strOf(p, "id") === tid);
  assertNoLiveProbe(targets, samples);
  const emits: EmitItem[] = [];
  const ctx: ProbeCtx = { now, nowIso, emits };
  let next = prepareAssetsLines(text, nowIso);
  for (const p of providers) {
    const pid = strOf(p, "id");
    if (has(pid)) next = clearProvider(next, p, pid, ctx);
  }
  const merged = mergeAll(next, targets, samples, low, ex, ctx);
  const afterP = finalizeAssetsText(splitLines(text), merged.lines) ?? text;
  const afterF = stampFollowups(afterP, admitAssetsMapping(afterP), nowIso);
  const lines = [
    ...emits.filter((e) => parsed.full || e.compact).map((e) => e.text),
    actionLine(merged.tally),
  ];
  return {
    bytes: afterF === text ? undefined : Buffer.from(afterF, "utf8"),
    lines,
    worst: merged.worst,
  };
}

function assertNoLiveProbe(
  targets: readonly YamlMap[],
  samples: ReadonlyMap<string, ProbeSample> | undefined,
): void {
  for (const p of targets) {
    const pid = strOf(p, "id");
    if (has(pid) && inferKind(p) !== undefined && samples?.has(pid) !== true)
      deferNow("live probe sampling defers to Python");
  }
}

function mergeAll(
  lines: string[],
  targets: readonly YamlMap[],
  samples: ReadonlyMap<string, ProbeSample> | undefined,
  low: number,
  ex: number,
  ctx: ProbeCtx,
): { lines: string[]; tally: Map<string, number>; worst: number } {
  let next = lines;
  let worst = 0;
  const tally = new Map<string, number>();
  for (const p of targets) {
    const pid = strOf(p, "id");
    const s = pid === undefined ? undefined : samples?.get(pid);
    if (!has(pid) || s === undefined) continue;
    const m = mergeSample(next, p, pid, s, low, ex, ctx);
    next = m.lines;
    tally.set(m.status, (tally.get(m.status) ?? 0) + 1);
    worst = Math.max(worst, m.status === "exhausted" ? 4 : m.status === "low" ? 3 : 0);
  }
  return { lines: next, tally, worst };
}

function actionLine(tally: ReadonlyMap<string, number>): string {
  const total = [...tally.values()].reduce((a, b) => a + b, 0);
  const sum = ["ok", "low", "exhausted", "unverified"]
    .filter((k) => (tally.get(k) ?? 0) > 0)
    .map((k) => `${tally.get(k)} ${k}`)
    .join(", ");
  return `action: ${total > 0 ? `probed ${total} provider(s) (${sum}); ` : "no provider was probed; "}run select to apply them`;
}

function readPreflight(targetArg: string, ops: AssetsFileOps): Buffer {
  try {
    const snap = ops.readFile(resolveAssetsTarget(targetArg, ops));
    if (snap !== undefined) return snap.bytes;
  } catch {
    deferNow("assets target error");
  }
  deferNow("missing assets file defers to Python");
}

function runTx(
  targetArg: string,
  argv: readonly string[],
  parsed: ParsedProbe,
  now: Now,
  nowIso: string,
  durability: boolean,
  ops: AssetsFileOps,
  options: ProbeCommandOptions | undefined,
): CommandResult {
  let planned: PlannedProbe | undefined;
  try {
    editAssetsTransaction(
      targetArg,
      ({ bytes }) => (planned = planProbe(bytes, parsed, now, nowIso, options?.samples)).bytes,
      {
        argv: options?.rerunArgv ?? ["orch.py", "probe", ...argv],
        create: false,
        durability,
        ops,
        ...options,
      },
    );
  } catch (error) {
    return txError(error);
  }
  return handled(planned?.worst ?? 0, [...(planned?.lines ?? [])]);
}

/** Run native `probe` write/merge path under lock K with preflight defer-before-lock. */
export function runProbeCommand(
  argv: readonly string[],
  options?: ProbeCommandOptions,
): CommandResult {
  return guarded(() => {
    const env = options?.env ?? process.env;
    const home = options?.home ?? env.HOME;
    if (home === undefined || home === "") deferNow("missing HOME");
    const parsed = parseProbeArgv(argv);
    const { iso: nowIso, now } = parseProbeNow(parsed.now, env);
    const ops: AssetsFileOps = { ...nodeAssetsFileOps(), ...options?.ops };
    const targetArg = parsed.assets ?? assetsPath(env, home);
    const bytes = readPreflight(targetArg, ops);
    const durability =
      preference(admitAssetsMapping(decodeUtf8(bytes)), "daemon.durability") === "on";
    planProbe(bytes, parsed, now, nowIso, options?.samples);
    return runTx(targetArg, argv, parsed, now, nowIso, durability, ops, options);
  });
}
