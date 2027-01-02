import * as fs from "node:fs";
import process from "node:process";

import { runDiscover, saveDiscovery, type SelectCapture } from "../commands/ops/discover.ts";
export { splitSelectPrefix } from "../commands/shared/py-argparse.ts";
import type { ReadBytes, YamlMap, YamlValue } from "../core/entry.ts";
import { withAssetsFlag } from "../host/discovery-action.ts";
import {
  admitDiscovery,
  exportPath,
  profileFor,
  setupNote,
  staleAdvice,
  extractFlag,
  hasFlag,
  hasHelpFlag,
  hookRejectionNote,
  readAvailableSnapshot,
  tryLoadAssetsMap,
  type DiscoveryAdmission,
  type DiscoveryEnv,
} from "../host/discovery-guard.ts";
import {
  detectDiscoveryHarness,
  readAssetsBytes,
  trimOpt,
  type ParsedAvailableFile,
} from "../host/discovery.ts";
import { hasProvenArgparseError, looksLikeOption } from "./bridge-argparse.ts";
import { runtimeSettings } from "./router.ts";
import { encodingProblem, probeArgvBeforeConfig } from "./wire-assets.ts";

export type BridgeArgvResult =
  | { status: "exit"; code: number }
  | {
      status: "run";
      argv: string[];
      probeHarness?: string | undefined;
      probeSnapshot?: ParsedAvailableFile | undefined;
      pythonPrefix?: readonly string[] | undefined;
      afterSuccess?: (() => void) | undefined;
    };
type BridgeRun = BridgeArgvResult | { status: "defer" };
export type BridgeOptions = {
  selectCapture?: SelectCapture | undefined;
  env?: DiscoveryEnv | undefined;
  cwd?: string | undefined;
  read?: ReadBytes | undefined;
  stdout?: ((text: string) => void) | undefined;
  stderr?: ((text: string) => void) | undefined;
};
type Opts = BridgeOptions & { env: DiscoveryEnv; cwd: string; passiveProbe?: true };
type Ctx = {
  argv: readonly string[];
  subArgv: readonly string[];
  cmd: string;
  globalHarness: string | undefined;
  assetsArg: string | undefined;
};
const BRIDGE = new Set(
  "check select launch escalate defer exhaust rebalance land-check followups probe pause board report review-round".split(
    " ",
  ),
);
const run = (argv: readonly string[]): BridgeArgvResult => ({ status: "run", argv: [...argv] });
function toPlain(v: YamlValue): unknown {
  if (v instanceof Map) {
    const out: [string, unknown][] = [];
    v.forEach((x, k) => out.push([k, toPlain(x)]));
    return Object.fromEntries(out);
  }
  return Array.isArray(v) ? v.map(toPlain) : v;
}
export function splitLeadingHarness(argv: readonly string[]): {
  cmd: string | undefined;
  subArgv: string[];
  globalHarness: string | undefined;
  deferredProbe?: true;
} {
  let i = 0;
  let globalHarness: string | undefined;
  let ambiguousProbePrefix = false;
  while (i < argv.length) {
    const t = argv[i] ?? "";
    const eq = t.indexOf("=");
    const name = eq < 0 ? t : t.slice(0, eq);
    if (!name.startsWith("--") || name.length < 4 || !"--harness".startsWith(name)) break;
    if (eq < 0 && (argv[i + 1] === undefined || looksLikeOption(argv[i + 1] ?? ""))) break;
    globalHarness = eq >= 0 ? t.slice(eq + 1) : argv[i + 1];
    // Python versions differ on which separate dash-number tokens are values.
    if (
      eq < 0 &&
      globalHarness?.startsWith("-") === true &&
      globalHarness !== "-" &&
      !globalHarness.includes(" ")
    )
      ambiguousProbePrefix = true;
    i += eq >= 0 ? 1 : 2;
  }
  const subArgv = argv.slice(i + 1);
  if (argv[i] === "probe" && ambiguousProbePrefix)
    return { cmd: undefined, subArgv, globalHarness, deferredProbe: true };
  return { cmd: argv[i], subArgv, globalHarness };
}
function scanAssetsFlag(argv: readonly string[]): string | null | undefined {
  let out: string | null | undefined;
  for (let i = 0; i < argv.length && argv[i] !== "--"; i++) {
    const t = argv[i] ?? "";
    const eq = t.indexOf("=");
    const name = eq < 0 ? t : t.slice(0, eq);
    if (!name.startsWith("--") || name.length < 4 || !"--assets".startsWith(name)) continue;
    const raw = eq >= 0 ? t.slice(eq + 1) : argv[i + 1];
    if (eq < 0 && (raw === undefined || looksLikeOption(raw))) return null;
    if (eq < 0) i++;
    out = raw !== undefined && raw.trim() !== "" ? raw : null;
  }
  return out;
}
let lastWire:
  | { argv: readonly string[]; env: DiscoveryEnv; cwd: string; res: BridgeArgvResult }
  | undefined;
function bridgeGate(argv: readonly string[], cmd: string | undefined, opts: Opts, read: ReadBytes) {
  if (
    cmd === undefined ||
    !BRIDGE.has(cmd) ||
    opts.env.AO_ENGINE === "python" ||
    encodingProblem(argv, opts.env) !== undefined
  )
    return undefined;
  const assets = tryLoadAssetsMap(opts.env, opts.cwd, undefined, read);
  if (assets === undefined) return undefined;
  const prefs = assets.get("preferences");
  const rt = prefs instanceof Map ? prefs.get("runtime") : undefined;
  const ov = rt instanceof Map ? rt.get("slice_overrides") : undefined;
  if (ov !== undefined && ov !== null) {
    if (!(ov instanceof Map)) return undefined;
    const pin = ov.get(cmd);
    if (pin !== undefined && pin !== "native" && pin !== "node") return undefined;
  }
  const settings = runtimeSettings(toPlain(assets), opts.env);
  return settings.error !== null || settings.engine === "python" ? undefined : assets;
}
const emit = (fn: ((t: string) => void) | undefined, fd: 1 | 2, s: string): void => {
  if (fn !== undefined) fn(s);
  else if (s !== "") {
    try {
      fs.writeSync(fd, s);
    } catch {
      // Ignore EPIPE/ENOSPC on advisory output.
    }
  }
};
function reportSelectHookRejection(argv: readonly string[], opts: Opts, assets?: YamlMap): void {
  const { cmd, subArgv, globalHarness } = splitLeadingHarness(argv);
  if (cmd !== "select" || hasHelpFlag(subArgv)) return;
  const { env, cwd, read } = opts;
  const note = hookRejectionNote({ argv: subArgv, env, cwd, globalHarness, assets, read });
  if (note) emit(opts.stderr, 2, note);
}
function applyAdmitted(
  ctx: Ctx,
  admitted: ReturnType<typeof admitDiscovery>,
  opts: Opts,
  assets: YamlMap | undefined,
): BridgeRun {
  if (admitted.kind === "held") {
    if (hasProvenArgparseError(ctx.cmd, ctx.subArgv, false)) return run(ctx.argv);
    reportSelectHookRejection(ctx.argv, opts, assets);
    emit(opts.stdout, 1, withAssetsFlag(admitted.stdout, ctx.assetsArg));
    emit(opts.stderr, 2, admitted.stderr);
    return { status: "exit", code: admitted.exitCode };
  }
  if (admitted.kind !== "admitted") return run(ctx.argv);
  const path = admitted.event === "admit_cache" ? admitted.cachePath : undefined;
  if (
    (path !== undefined || admitted.offlineNote !== undefined) &&
    hasProvenArgparseError(ctx.cmd, ctx.subArgv, true)
  )
    return run(ctx.argv);
  if (admitted.offlineNote !== undefined) {
    if (opts.passiveProbe === true) return { status: "defer" };
    emit(opts.stderr, 2, staleAdvice(opts.env, admitted.offlineNote));
  }
  return path === undefined ? run(ctx.argv) : injectCache(ctx, opts, path, admitted.harness);
}

function injectCache(ctx: Ctx, opts: Opts, path: string, harness: string | undefined): BridgeRun {
  const override = opts.env.AGENT_ORCHESTRATION_HARNESS;
  const scoped =
    ctx.cmd === "probe" ? trimOpt(override) !== undefined : (override ?? "").trim() !== "";
  const injectedHarness =
    harness !== "t3" && ctx.globalHarness === undefined && !scoped ? harness : undefined;
  const sep = ctx.argv.indexOf("--");
  const offered = `@${path}`;
  const av = ["--available", offered];
  const next =
    sep < 0 ? [...ctx.argv, ...av] : [...ctx.argv.slice(0, sep), ...av, ...ctx.argv.slice(sep)];
  const snapshot = ctx.cmd === "probe" ? readAvailableSnapshot(offered, opts.cwd) : undefined;
  const newProbeScope =
    ctx.cmd === "probe" && (ctx.globalHarness !== undefined || injectedHarness !== undefined);
  if (newProbeScope && (snapshot?.ok !== true || snapshot.cacheHarness !== harness))
    return { status: "defer" };
  return {
    status: "run",
    argv: next,
    ...(ctx.cmd === "probe" && injectedHarness !== undefined
      ? { probeHarness: injectedHarness }
      : {}),
    ...(snapshot === undefined ? {} : { probeSnapshot: snapshot }),
    ...(injectedHarness === undefined ? {} : { pythonPrefix: ["--harness", injectedHarness] }),
  };
}
type OmittedAdmission = { kind: "resolved"; admitted: DiscoveryAdmission } | { kind: "capture" };

/** Pure read-only post-initial-admission decision shared by `refreshOmitted` and `selectDiscoveryOutcome`. */
function resolveOmittedAdmission(opts: Parameters<typeof admitDiscovery>[0]): OmittedAdmission {
  const admitted = admitDiscovery(opts);
  if (admitted.kind === "held" && admitted.event === "hold_conflicting_cache")
    return { kind: "resolved", admitted };
  const { assets, command, argv } = opts;
  const refresh =
    (admitted.kind === "passthrough" && admitted.refresh === true) ||
    (admitted.kind === "held" && admitted.event === "hold_missing_cache") ||
    (command === "escalate" && admitted.kind === "passthrough") ||
    (command === "probe" &&
      !hasFlag(argv, "--init") &&
      (admitted.kind === "passthrough" ? admitted.refresh !== false : hasFlag(argv, "--fresh")));
  if (
    !refresh ||
    assets === undefined ||
    hasHelpFlag(argv) ||
    hasFlag(argv, "--available") ||
    hasProvenArgparseError(command, argv, true)
  )
    return { kind: "resolved", admitted };
  if (!mayCapture(opts))
    return { kind: "resolved", admitted: admitDiscovery({ ...opts, attempted: true }) };
  return { kind: "capture" };
}

function refreshOmitted(
  opts: Parameters<typeof admitDiscovery>[0],
  flag: string | null | undefined,
  bridge: Opts,
): DiscoveryAdmission | undefined {
  const plan = resolveOmittedAdmission(opts);
  if (plan.kind === "resolved") return plan.admitted;
  if (bridge.passiveProbe === true) return undefined;
  captureOmitted(opts, flag, bridge.selectCapture);
  return admitDiscovery({ ...opts, attempted: true });
}

function mayCapture({ env, globalHarness, assets }: Parameters<typeof admitDiscovery>[0]): boolean {
  const harness = detectDiscoveryHarness(env, globalHarness);
  if (harness === undefined || env.AO_OFFLINE === "1") return false;
  const profile = profileFor(assets, harness);
  return (
    exportPath(env) !== undefined ||
    profile?.has("discovery_command") === true ||
    profile?.has("discovery_profile") === true ||
    ["codex", "claude", "antigravity", "gemini"].includes(harness)
  );
}

function captureOmitted(
  { assets, command, argv, env, cwd, globalHarness }: Parameters<typeof admitDiscovery>[0],
  flag: string | null | undefined,
  selectCapture: SelectCapture | undefined,
): boolean {
  const attempted = command === "select" ? selectCapture?.attempt : undefined;
  if (attempted !== undefined)
    return attempted.prepared !== undefined && saveDiscovery(attempted.prepared).exitCode === 0;
  const harness = detectDiscoveryHarness(env, globalHarness);
  if (harness === undefined || assets === undefined) return false;
  const envId = extractFlag(argv, "--environment-id");
  const captured = runDiscover(
    [
      "--capture",
      "--harness",
      harness,
      ...(envId === undefined ? [] : ["--environment-id", envId]),
      ...(typeof flag === "string" ? ["--assets", flag] : []),
    ],
    { env, cwd, loadedAssets: assets },
  );
  return captured.exitCode === 0;
}

function resolveBridgeAssets(
  argv: readonly string[],
  cmd: string | undefined,
  subArgv: readonly string[],
  opts: Opts,
  read: ReadBytes,
): { assets: YamlMap | undefined; flag: string | undefined } | undefined {
  const defAssets = bridgeGate(argv, cmd, opts, read);
  if (defAssets === undefined || cmd === undefined) return undefined;
  const flag = scanAssetsFlag(subArgv);
  const autoSave = cmd === "check" || cmd === "probe";
  if (flag === null && !autoSave) return undefined;
  const assets =
    flag === undefined
      ? defAssets
      : flag === null
        ? undefined
        : tryLoadAssetsMap(opts.env, opts.cwd, flag, read);
  return assets === undefined && !autoSave ? undefined : { assets, flag: flag ?? undefined };
}

/** Read-only check of whether discovery can supply offers, hold without Python, or pass through. */
export function selectDiscoveryOutcome(
  argv: readonly string[],
  opts: { env: DiscoveryEnv; cwd: string; read?: ReadBytes | undefined },
): "supply" | "held" | "passthrough" {
  const { cmd, subArgv, globalHarness } = splitLeadingHarness(argv);
  if (cmd !== "select") return "passthrough";
  const read = opts.read ?? readAssetsBytes;
  const res = resolveBridgeAssets(argv, cmd, subArgv, { ...opts, read }, read);
  if (res?.assets === undefined) return "passthrough";
  const plan = resolveOmittedAdmission({
    command: cmd,
    argv: subArgv,
    env: opts.env,
    cwd: opts.cwd,
    globalHarness,
    assets: res.assets,
    read,
  });
  if (plan.kind === "capture" || plan.admitted.kind === "admitted") return "supply";
  return plan.admitted.kind === "held" ? "held" : "passthrough";
}

function runBridge(argv: readonly string[], opts: Opts): BridgeRun {
  const { cmd, subArgv: original, globalHarness } = splitLeadingHarness(argv);
  const probe = probeArgvBeforeConfig(cmd, original, opts.env);
  if (probe?.status === "handled") return run(argv);
  if (cmd === "probe" && globalHarness !== undefined && probe?.status === "defer") return run(argv);
  // Supported probe options are resolved for discovery. Deferred calls use the usual bridge.
  const subArgv =
    probe?.status === "parsed"
      ? Array.from(probe.flags, ([name, value]) => (value === true ? name : `${name}=${value}`))
      : original;
  const read = opts.read ?? readAssetsBytes;
  const resolved = resolveBridgeAssets(argv, cmd, subArgv, opts, read);
  if (resolved === undefined || cmd === undefined) return run(argv);
  return runWithAssets(
    { argv, subArgv, cmd, globalHarness, assetsArg: resolved.flag },
    opts,
    resolved.assets,
    read,
  );
}

function runWithAssets(
  ctx: Ctx,
  opts: Opts,
  assets: YamlMap | undefined,
  read: ReadBytes,
): BridgeRun {
  const { env, cwd } = opts;
  const { argv, subArgv, cmd, globalHarness, assetsArg: flag } = ctx;
  const availability = cmd === "probe" ? extractFlag(subArgv, "--available") : undefined;
  // Inline offers and --init need no bridge effects. Let the fallback handle @file autosave.
  if (opts.passiveProbe === true && (availability !== undefined || hasFlag(subArgv, "--init")))
    return availability?.startsWith("@") === true ? { status: "defer" } : run(argv);
  const probeSnapshot =
    availability?.startsWith("@") === true ? readAvailableSnapshot(availability, cwd) : undefined;
  const admitOpts = {
    command: cmd,
    argv: subArgv,
    env,
    cwd,
    globalHarness,
    assets,
    ...(assets === undefined ? { assetsFile: flag ?? "" } : {}),
    read,
  };
  if (cmd === "check") {
    return {
      status: "run",
      argv: [...argv],
      afterSuccess: () => {
        if (!hasFlag(subArgv, "--available") && !hasHelpFlag(subArgv)) {
          const note = setupNote(env, cwd, assets, detectDiscoveryHarness(env, globalHarness));
          if (note) emit(opts.stderr, 2, note);
        }
        const admitted = admitDiscovery(admitOpts);
        if (admitted.kind === "admitted" && admitted.offlineNote !== undefined)
          emit(opts.stderr, 2, staleAdvice(opts.env, admitted.offlineNote));
      },
    };
  }
  const admitted = refreshOmitted(admitOpts, flag, opts);
  if (admitted === undefined) return { status: "defer" };
  const result = applyAdmitted(ctx, admitted, opts, assets);
  return result.status === "run" && probeSnapshot !== undefined
    ? { ...result, probeSnapshot }
    : result;
}
export function applyDiscoveryBridge(argv: readonly string[], opts: Opts): BridgeRun {
  const passive = argv[0] !== "probe" && splitLeadingHarness(argv).cmd === "probe";
  const res = runBridge(argv, passive ? { ...opts, passiveProbe: true } : opts);
  // Passive admission has no effects to replay. An active bridge may already have captured.
  lastWire = passive
    ? undefined
    : {
        argv,
        env: opts.env,
        cwd: opts.cwd,
        res: res.status === "defer" ? run(argv) : res,
      };
  return res;
}
export function prepareBridgeArgv(
  argv: readonly string[],
  opts: BridgeOptions = {},
): BridgeArgvResult {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const cached = lastWire?.argv === argv && lastWire.env === env && lastWire.cwd === cwd;
  const res = cached
    ? (lastWire as NonNullable<typeof lastWire>).res
    : runBridge(argv, { ...opts, env, cwd });
  lastWire = undefined;
  if (res.status === "defer") return run(argv);
  // Only a rewritten select is bridged with cached discovery.
  if (res.status === "run" && res.argv.length > argv.length)
    reportSelectHookRejection(argv, { ...opts, env, cwd });
  if (res.status !== "run" || res.afterSuccess !== undefined) return res;
  if (cached && res.probeHarness !== undefined) {
    const raw = extractFlag(res.argv, "--available");
    const snapshot = raw === undefined ? undefined : readAvailableSnapshot(raw, cwd);
    if (snapshot?.ok !== true || snapshot.cacheHarness !== res.probeHarness) return run(argv);
  }
  return { status: "run", argv: [...(res.pythonPrefix ?? []), ...res.argv] };
}
