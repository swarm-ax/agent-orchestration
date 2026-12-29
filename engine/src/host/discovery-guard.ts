import * as fs from "node:fs";
import { join, resolve } from "node:path";

import { ASSETS_ENV, assetsPath, loadAssets, type ReadBytes } from "../core/entry.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { casefold } from "../plan-catalog/states.ts";
import { implementerOnlyPools, skipExplicitAdvisory } from "./discovery-c6.ts";
import { conflictMessage, resolveHostedCapture } from "./discovery-dispatch-cache.ts";
import { checkDiscoveryIntegrity, type DiscoveryIntegrityIssue } from "./discovery-integrity.ts";
import {
  exportPath,
  hasDiscoveryHook,
  profileFor,
  readHookRejectionNote,
  usable,
} from "./discovery-live.ts";
import * as disc from "./discovery.ts";
export { readAvailableSnapshot } from "./available-snapshot.ts";
export { exportPath, profileFor, setupNote, staleAdvice } from "./discovery-live.ts";

export type AdmissionState = "pending" | "admitted" | "held";
type HeldEvent = "hold_missing_cache" | "hold_conflicting_cache" | "hold_cross_family_omission";
export type AdmissionEvent = "admit_inline" | "admit_file" | "admit_cache" | HeldEvent;
const NONE: Record<AdmissionEvent, AdmissionState | null> = {
  admit_inline: null,
  admit_file: null,
  admit_cache: null,
  hold_missing_cache: null,
  hold_conflicting_cache: null,
  hold_cross_family_omission: null,
};
export const DISCOVERY_ADMISSION_TRANSITIONS = {
  pending: {
    admit_inline: "admitted",
    admit_file: "admitted",
    admit_cache: "admitted",
    hold_missing_cache: "held",
    hold_conflicting_cache: "held",
    hold_cross_family_omission: "held",
  },
  admitted: NONE,
  held: NONE,
} as const satisfies Record<AdmissionState, Record<AdmissionEvent, AdmissionState | null>>;
export function transitionAdmission(
  s: AdmissionState,
  e: AdmissionEvent,
):
  | { ok: true; state: AdmissionState }
  | { ok: false; error: "illegal-transition"; state: AdmissionState; event: AdmissionEvent } {
  const next: AdmissionState | null = DISCOVERY_ADMISSION_TRANSITIONS[s][e];
  return next === null
    ? { ok: false, error: "illegal-transition", state: s, event: e }
    : { ok: true, state: next };
}
export type DiscoveryEnv = Readonly<Record<string, string | undefined>>;
export type DiscoveryAdmission =
  | {
      kind: "admitted";
      state: "admitted";
      event: "admit_inline" | "admit_file" | "admit_cache";
      pairs?: string[] | undefined;
      cachePath?: string | undefined;
      harness?: string | undefined;
      offlineNote?: string | undefined;
      freshCache?: disc.DiscoveryCache | undefined;
      excludeProviders?: readonly string[] | undefined;
    }
  | { kind: "held"; state: "held"; event: HeldEvent; exitCode: 1; stdout: string; stderr: string }
  | { kind: "passthrough"; refresh?: boolean };
const MAX_BYTES = 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const BRIDGE = new Set(
  "select launch escalate defer exhaust rebalance land-check followups probe pause board report review-round".split(
    " ",
  ),
);
const GUARDED = new Set("select launch escalate land-check".split(" "));
const AUTOSAVE = new Set(["check", "probe"]);
const EXCLUDE_OK = new Set(["select", "launch"]);
const LAUNCH_BOOLS =
  "--print-brief --no-probe --doc-review --no-doc-review --full --dry-run --json".split(" ");
const flagMatch = (t: string, n: string): boolean =>
  t === n || (n.startsWith("--") && t.startsWith("--") && t.length >= 4 && n.startsWith(t));
const scanFlag = (argv: readonly string[], name: string): { seen: boolean; values: string[] } => {
  let seen = false;
  const values: string[] = [];
  for (let i = 0; i < argv.length && argv[i] !== "--"; i++) {
    const t = argv[i] ?? "";
    const eq = t.indexOf("=");
    if (!flagMatch(eq < 0 ? t : t.slice(0, eq), name)) continue;
    seen = true;
    const v = eq >= 0 ? t.slice(eq + 1) : argv[++i];
    if (v !== undefined) values.push(v);
  }
  return { seen, values };
};
export const hasFlag = (argv: readonly string[], name: string): boolean =>
  scanFlag(argv, name).seen;
export const hasHelpFlag = (argv: readonly string[]): boolean =>
  hasFlag(argv, "-h") || hasFlag(argv, "--help");
export const extractFlag = (argv: readonly string[], name: string): string | undefined =>
  scanFlag(argv, name).values.at(-1);
export const missingCacheAction = (h: string | undefined, env: DiscoveryEnv = {}): string =>
  h !== "t3"
    ? "action: set AO_HARNESS_DISCOVERY_FILE to the harness export or pass --available for this call"
    : hasDiscoveryHook(env)
      ? `action: call orchestrator_capabilities (unfiltered) to refresh t3 discovery automatically, then rerun select`
      : `action: configure a PostToolUse hook (scripts/orch discover --hook) or set AO_HARNESS_DISCOVERY_FILE to the harness export, or pass --available for this call`;
function issueAction(
  i: DiscoveryIntegrityIssue,
  cmd?: string,
  crossPath?: string,
  fromSpec?: boolean,
): string {
  const om = i.omitted.join(", ");
  if (cmd !== undefined && cmd !== "discover" && i.action.includes("--replace"))
    return i.action.replace(
      "pass --replace to overwrite",
      "run scripts/orch discover --from <file> --replace",
    );
  if (i.code === "subset_omission") {
    if (fromSpec === true)
      return crossPath !== undefined
        ? `add omitted (${om}) to available: in the launch spec, pass --available @${crossPath} on the command line, or pass --exclude-provider <id> to narrow`
        : `remove or complete available: in the launch spec (omitted: ${om}), or pass --exclude-provider <id> to narrow`;
    if (crossPath !== undefined)
      return `pass --available @${crossPath} (or include omitted: ${om}), or pass --exclude-provider <id> to narrow`;
    if (cmd !== undefined && !EXCLUDE_OK.has(cmd))
      return `rerun ${cmd} without --available to use full discovery (omitted: ${om})`;
  } else if (i.code === "sibling_omission") {
    if (fromSpec === true)
      return `include sibling account(s) (${om}) in the launch spec available:${crossPath !== undefined ? "" : ", remove available:"}, or pass --exclude-provider <id>`;
    if (cmd !== undefined && !EXCLUDE_OK.has(cmd))
      return `include sibling account(s) (${om}) or refresh discovery and rerun ${cmd}`;
  }
  return i.action;
}
export const formatIntegrityIssues = (
  issues: readonly DiscoveryIntegrityIssue[],
  cmd?: string,
  crossPath?: string,
  fromSpec?: boolean,
): string =>
  issues
    .flatMap((i) => [`error: ${i.message}`, `action: ${issueAction(i, cmd, crossPath, fromSpec)}`])
    .join("\n") + "\n";
const nonEmpty = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
export function canonicalProviderResolver(
  assets: YamlMap | undefined,
  h: string | undefined,
): (id: string) => string {
  const map = new Map<string, string>();
  const raw = assets?.get("providers");
  for (const e of Array.isArray(raw) ? (raw as unknown[]) : []) {
    const tid = e instanceof Map ? nonEmpty(e.get("id")) : undefined;
    if (tid === undefined) continue;
    map.set(casefold(tid), tid);
    const al: unknown = (e as YamlMap).get("aliases");
    const sc: unknown =
      al instanceof Map && h !== undefined ? (al.get(h) ?? al.get(casefold(h))) : al;
    for (const a of typeof sc === "string" ? [sc] : Array.isArray(sc) ? sc : []) {
      const ta = nonEmpty(a);
      if (ta !== undefined) map.set(casefold(ta), tid);
    }
  }
  return (id: string): string => map.get(casefold(id.trim())) ?? id.trim();
}
function filterAllowlist(
  pairs: readonly string[],
  assets: YamlMap | undefined,
  h: string | undefined,
  canon: (id: string) => string,
): string[] {
  const hs = assets?.get("harnesses");
  if (!(hs instanceof Map) || h === undefined) return [...pairs];
  let hp: unknown;
  hs.forEach((v, k) => {
    if (casefold(k) === casefold(h)) hp = v instanceof Map ? v.get("providers") : undefined;
  });
  if (!(hp instanceof Map)) return [...pairs];
  const ok = new Set([...hp.keys()].map(casefold));
  return pairs.filter(
    (p) => p.indexOf(":") > 0 && ok.has(casefold(canon(p.slice(0, p.indexOf(":"))))),
  );
}
function readRegular(full: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    const s = fs.statSync(full);
    if (!s.isFile() || s.size > MAX_BYTES) return undefined;
    fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const f = fs.fstatSync(fd);
    return f.isFile() && f.size <= MAX_BYTES ? fs.readFileSync(fd) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
export function readBoundedUtf8File(
  filePath: string,
  cwd: string,
  read = readRegular,
): string | undefined {
  try {
    const b = read(resolve(cwd, filePath));
    return b !== undefined ? utf8.decode(b) : undefined;
  } catch {
    return undefined;
  }
}
function resolveAssetsFile(env: DiscoveryEnv, cwd: string, exp?: string): string | undefined {
  if (exp === undefined)
    return (env.HOME ?? "") !== "" || nonEmpty(env[ASSETS_ENV]) !== undefined
      ? assetsPath(env, env.HOME ?? "")
      : undefined;
  if (!exp.startsWith("~")) return resolve(cwd, exp);
  const home = exp.startsWith("~/") ? nonEmpty(env.HOME) : undefined;
  return home !== undefined ? resolve(cwd, join(home, exp.slice(2))) : undefined;
}
export function tryLoadAssetsMap(
  env: DiscoveryEnv,
  cwd: string,
  explicitPath?: string,
  read?: ReadBytes,
): YamlMap | undefined {
  try {
    const exp = nonEmpty(explicitPath);
    const t = resolveAssetsFile(env, cwd, exp);
    if (t === undefined) return undefined;
    const rd = read ?? readRegular;
    if (exp === undefined) {
      const loaded = loadAssets(t, rd);
      return loaded.ok ? loaded.assets : undefined;
    }
    const bytes = rd(t);
    const loaded = bytes !== undefined ? loadAssets(t, () => bytes) : undefined;
    return loaded?.ok === true ? loaded.assets : undefined;
  } catch {
    return undefined;
  }
}
const PASS: DiscoveryAdmission = { kind: "passthrough" };
const csv = (s: string): string[] =>
  s
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
const admitWith = (
  event: "admit_inline" | "admit_file" | "admit_cache",
  extra?: Partial<Extract<DiscoveryAdmission, { kind: "admitted" }>>,
): DiscoveryAdmission => (
  transitionAdmission("pending", event),
  { kind: "admitted", state: "admitted", event, ...extra }
);
const holdWith = (event: HeldEvent, stdout: string): DiscoveryAdmission => (
  transitionAdmission("pending", event),
  { kind: "held", state: "held", event, exitCode: 1, stdout, stderr: "" }
);
type Ctx = ReturnType<typeof makeCtx>;
function launchSpecPath(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? "";
    if (t === "--") return argv[i + 1];
    if (flagMatch(t, "--paths") && !t.includes("=")) {
      while (i + 1 < argv.length && !(argv[i + 1] ?? "").startsWith("-")) i++;
    } else if (t.startsWith("-")) {
      if (!t.includes("=") && !LAUNCH_BOOLS.some((b) => flagMatch(t, b))) i++;
    } else return t;
  }
  return undefined;
}
function launchSpecMeta(argv: readonly string[], cwd: string) {
  try {
    const spec = launchSpecPath(argv);
    const text = spec === undefined ? undefined : readBoundedUtf8File(spec, cwd);
    const doc = text === undefined ? undefined : parseYaml(text);
    if (!(doc instanceof Map)) return {};
    const av: unknown = doc.get("available");
    const list = Array.isArray(av)
      ? av.map(nonEmpty).filter((x): x is string => x !== undefined)
      : [];
    return {
      avail: nonEmpty(av) ?? (list.length > 0 ? list : undefined),
      harness: nonEmpty(doc.get("harness")),
    };
  } catch {
    return {};
  }
}
function explicitAdvisory(
  cmd: string,
  ctx: Ctx,
  event: "admit_inline" | "admit_file",
  offeredPairs: readonly string[],
  extraExcl: readonly string[],
  fromSpec?: boolean,
): DiscoveryAdmission {
  const role = extractFlag(ctx.argv, "--role");
  const impl = extractFlag(ctx.argv, "--implementer");
  if (skipExplicitAdvisory(cmd, ctx.argv, offeredPairs, role, impl)) return PASS;
  const freshVerified =
    ctx.ex?.verified === true &&
    (disc.isDiscoveryCacheFresh(ctx.ex, { now: ctx.now, assets: ctx.assets }) ||
      usable(ctx.ex, ctx.assets, ctx.now))
      ? ctx.ex
      : undefined;
  const implExcl =
    cmd === "escalate" && role === "reviewer" && impl !== undefined && freshVerified !== undefined
      ? implementerOnlyPools(freshVerified, impl, ctx.canon, ctx.assetsFile)
      : [];
  // Python select uses the explicit offers without reporting omissions from discovery.
  const res =
    cmd === "select"
      ? undefined
      : checkDiscoveryIntegrity({
          assets: ctx.assets,
          existingCache: ctx.ex,
          now: ctx.now,
          harness: ctx.h,
          offeredPairs,
          excludeProviders: [...ctx.excl, ...extraExcl, ...implExcl],
          canonicalProvider: ctx.canon,
          explicitAdvisory: true,
        });
  const issue = res?.ok === false ? res.issues[0] : undefined;
  const act =
    issue !== undefined ? issueAction(issue, cmd, ctx.cross ? ctx.path : undefined, fromSpec) : "";
  return admitWith(event, {
    ...(event === "admit_file" ? { pairs: [...offeredPairs] } : {}),
    offlineNote: issue !== undefined ? `note: ${issue.message} (${act})\n` : undefined,
    freshCache: freshVerified,
    harness: ctx.h,
    excludeProviders: [...ctx.excl, ...extraExcl],
  });
}
function runIntegrity(
  ctx: Ctx,
  opts: Parameters<typeof checkDiscoveryIntegrity>[0],
): DiscoveryAdmission | undefined {
  const res = checkDiscoveryIntegrity({
    harness: opts.harness,
    assets: ctx.assets,
    existingCache: ctx.ex,
    now: ctx.now,
    offeredPairs: opts.offeredPairs,
    candidate: opts.candidate,
    forCacheWrite: opts.forCacheWrite,
    excludeProviders: opts.excludeProviders ?? ctx.excl,
    canonicalProvider: ctx.canon,
  });
  if (res.ok) return undefined;
  return admitWith("admit_file", {
    pairs: [...(opts.offeredPairs ?? opts.candidate?.pairs ?? [])],
    offlineNote: `note: skipped saving discovery cache (${res.issues.map((i) => i.message).join("; ")})\n`,
  });
}
const EXHAUST_SEL = "--self --complexity --risk --coordination".split(" ");
function skipOmitted(cmd: string, argv: readonly string[], ctx: Ctx): boolean {
  if (cmd === "defer") return hasFlag(argv, "--user-hold");
  if (cmd === "launch") return hasFlag(argv, "--check-brief") || ctx.cross;
  if (cmd === "probe") return hasFlag(argv, "--init");
  if (cmd === "exhaust")
    return (
      !EXHAUST_SEL.some((f) => hasFlag(argv, f)) && extractFlag(argv, "--role") !== "orchestrator"
    );
  return (
    cmd === "select" &&
    hasFlag(argv, "--override") &&
    extractFlag(argv, "--role") !== "reviewer" &&
    !hasFlag(argv, "--implementer")
  );
}
function needsRefresh(ctx: Ctx, fallback: string, fresh: boolean): boolean {
  if (ctx.attempted || ctx.cross) return false;
  if (exportPath(ctx.env) !== undefined) return true;
  if (fresh) return false;
  const profile = profileFor(ctx.assets, ctx.h ?? fallback);
  return (
    profile?.has("discovery_command") === true ||
    profile?.has("discovery_profile") === true ||
    ["codex", "claude", "antigravity", "gemini"].includes(ctx.h ?? "")
  );
}
function cacheHit(ctx: Ctx, cmd: string): DiscoveryAdmission | undefined {
  const { ex, path } = ctx;
  if (ex === undefined || path === undefined) return undefined;
  const fresh = disc.isDiscoveryCacheFresh(ex, { now: ctx.now, assets: ctx.assets });
  const offline = ctx.env.AO_OFFLINE === "1";
  if (!offline && needsRefresh(ctx, ex.harness, fresh))
    return cmd === "select" ? undefined : { kind: "passthrough", refresh: true };
  const pairs = cacheOffers(ex, ctx, fresh || usable(ex, ctx.assets, ctx.now, offline));
  if (pairs.length === 0) return undefined;
  const harness = ctx.h ?? ex.harness;
  const offlineNote = fresh
    ? undefined
    : offline
      ? `note: using expired ${harness} discovery cache under AO_OFFLINE=1\n`
      : `note: using stale ${harness} discovery cache\n`;
  return admitWith("admit_cache", { cachePath: path, harness, pairs, offlineNote });
}
function cacheOffers(
  cache: disc.DiscoveryCache,
  { assets, h, canon }: Pick<Ctx, "assets" | "h" | "canon">,
  eligible: boolean,
): string[] {
  return eligible ? filterAllowlist(cache.pairs, assets, h, canon) : [];
}
function admitOmitted(cmd: string, argv: readonly string[], ctx: Ctx): DiscoveryAdmission {
  if (cmd === "launch" && !hasFlag(argv, "--check-brief") && ctx.specAvail !== undefined) {
    const sa = ctx.specAvail;
    if (typeof sa === "string" && sa.startsWith("@"))
      return admitFile(cmd, sa.slice(1).trimStart(), false, ctx, true);
    const offeredPairs = typeof sa === "string" ? csv(sa) : sa;
    return explicitAdvisory(cmd, ctx, "admit_inline", offeredPairs, [], true);
  }
  if (skipOmitted(cmd, argv, ctx)) return PASS;
  if (ctx.foreignProbeCache) return { kind: "passthrough", refresh: false };
  if (ctx.conflict !== undefined && ctx.path !== undefined && ctx.h !== undefined)
    return holdWith("hold_conflicting_cache", conflictMessage(cmd, ctx.path, ctx.h, ctx.conflict));
  return (
    cacheHit(ctx, cmd) ??
    (cmd === "select" && !hasFlag(argv, "--override") && ctx.path !== undefined
      ? holdWith("hold_missing_cache", missingCacheAction(ctx.h, ctx.env) + "\n")
      : PASS)
  );
}
function catchInvalidSeg<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("invalid discovery ")) return undefined;
    throw err;
  }
}
const safeBuild = (o: Parameters<typeof disc.buildDiscoveryCache>[0]) =>
  catchInvalidSeg(() => disc.buildDiscoveryCache(o));
const safePath = (o: Parameters<typeof disc.discoveryCachePath>[0]) =>
  catchInvalidSeg(() => disc.discoveryCachePath(o));
function trySaveCache(path: string, cand: disc.DiscoveryCache | undefined): string | undefined {
  if (cand === undefined)
    return "note: skipped saving discovery cache (input has no providers[])\n";
  try {
    disc.writeDiscoveryCache(path, cand);
    return undefined;
  } catch (err) {
    return `note: could not save discovery cache to ${path} (${err instanceof Error ? err.message : String(err)}); continuing\n`;
  }
}
function autoSaveNote(ctx: Ctx, cand: disc.DiscoveryCache | undefined): string | undefined {
  if (ctx.assetsUnavailable)
    return `note: skipped saving discovery cache (cannot read --assets ${ctx.explicitAssets})\n`;
  if (ctx.path === undefined)
    return "note: skipped saving discovery cache (cannot determine discovery cache path)\n";
  return trySaveCache(ctx.path, cand);
}
const unrunnableIds = (p: Extract<disc.ParsedAvailableFile, { ok: true }>): string[] =>
  p.capabilities
    ? (p.providers ?? []).filter((x) => !x.can_run_child || x.models.length === 0).map((x) => x.id)
    : [];
function admitFile(
  cmd: string,
  rawFile: string,
  autoSave: boolean,
  ctx: Ctx,
  fromSpec?: boolean,
): DiscoveryAdmission {
  const text = readBoundedUtf8File(rawFile, ctx.cwd, ctx.readInput);
  const parsed = text === undefined ? undefined : disc.parseAvailableFileContent(rawFile, text);
  if (parsed === undefined || !parsed.ok) {
    if (!autoSave) return PASS;
    const reason = parsed === undefined ? `cannot read ${rawFile}` : parsed.reason;
    return admitWith("admit_file", {
      offlineNote: `note: skipped saving discovery cache (${reason})\n`,
    });
  }
  if (!autoSave)
    return explicitAdvisory(cmd, ctx, "admit_file", parsed.pairs, unrunnableIds(parsed), fromSpec);
  const h = parsed.capabilities ? (ctx.h ?? ctx.ex?.harness ?? "t3") : ctx.h;
  const cand =
    parsed.capabilities && parsed.providers !== undefined
      ? safeBuild({
          harness: h ?? "t3",
          environmentId: ctx.envId,
          source: "file",
          providers: parsed.providers,
          assets: ctx.assets,
          now: ctx.now,
        })
      : undefined;
  const unrunnable =
    cand === undefined && parsed.capabilities && parsed.providers !== undefined
      ? parsed.providers.filter((p) => !p.can_run_child).map((p) => p.id)
      : [];
  const skipped = runIntegrity(ctx, {
    harness: h,
    ...(cand !== undefined
      ? { candidate: cand, forCacheWrite: true }
      : {
          offeredPairs: parsed.pairs,
          forCacheWrite: true,
          ...(unrunnable.length > 0 ? { excludeProviders: [...ctx.excl, ...unrunnable] } : {}),
        }),
  });
  if (skipped !== undefined) return skipped;
  const offlineNote = autoSaveNote(ctx, cand);
  return admitWith("admit_file", { pairs: parsed.pairs, offlineNote });
}
function resolveCtxAssets(opts: {
  argv: readonly string[];
  env: DiscoveryEnv;
  cwd: string;
  assets?: YamlMap | undefined;
  assetsFile?: string | undefined;
  read?: ReadBytes | undefined;
}) {
  if (opts.assets !== undefined)
    return { assets: opts.assets, explicitAssets: undefined, assetsUnavailable: false };
  const raw = opts.assetsFile ?? extractFlag(opts.argv, "--assets");
  const explicitAssets =
    raw !== undefined || hasFlag(opts.argv, "--assets") ? (raw ?? "") : undefined;
  const assets =
    explicitAssets === ""
      ? undefined
      : tryLoadAssetsMap(opts.env, opts.cwd, explicitAssets, opts.read);
  return {
    assets,
    explicitAssets,
    assetsUnavailable: explicitAssets !== undefined && assets === undefined,
  };
}
export function hookRejectionNote(
  opts: Parameters<typeof resolveCtxAssets>[0] & { globalHarness?: string | undefined },
): string {
  const { argv, env, cwd, globalHarness } = opts;
  const h = disc.detectDiscoveryHarness(env, globalHarness);
  if (h === undefined) return "";
  const environmentId = extractFlag(argv, "--environment-id") ?? env.T3_ENVIRONMENT_ID;
  const path = safePath({ harness: h, environmentId, env, cwd });
  if (path === undefined) return "";
  return readHookRejectionNote(resolve(cwd, path), cwd, (cache) => {
    const { assets, assetsUnavailable } = resolveCtxAssets(opts);
    const fresh = !assetsUnavailable && disc.isDiscoveryCacheFresh(cache, { assets });
    return (
      cacheOffers(cache, { assets, h, canon: canonicalProviderResolver(assets, h) }, fresh).length >
      0
    );
  });
}
type AdmissionOptions = {
  command: string;
  argv: readonly string[];
  env: DiscoveryEnv;
  cwd: string;
  globalHarness?: string | undefined;
  assets?: YamlMap | undefined;
  assetsFile?: string | undefined;
  read?: ReadBytes | undefined;
  now?: Date | undefined;
  readInput?: ((path: string, noFollow?: boolean) => Buffer | undefined) | undefined;
  readCache?: ((path: string, noFollow: boolean) => Buffer | undefined) | undefined;
  attempted?: boolean;
  stagedCache?: { reused?: boolean; cachePath: string; candidate: disc.DiscoveryCache } | undefined;
};

function readContextCapture(opts: AdmissionOptions, path: string | undefined) {
  if (path === undefined) return undefined;
  const staged = opts.stagedCache;
  return staged?.cachePath === path
    ? staged.candidate
    : disc.readDiscoveryCache(path, opts.readCache);
}

function foreignProbeCache(
  { command, globalHarness }: AdmissionOptions,
  found: disc.DiscoveryCache | undefined,
  harness: string | undefined,
): boolean {
  return (
    command === "probe" &&
    disc.trimOpt(globalHarness) !== undefined &&
    found !== undefined &&
    found.harness !== harness
  );
}

function makeCtx(opts: AdmissionOptions) {
  const { command: cmd, argv, env, cwd } = opts;
  const dispatch = disc.discoveryHarnessContext(env, opts.globalHarness);
  const spec = cmd === "launch" ? launchSpecMeta(argv, cwd) : {};
  const childH = cmd === "launch" ? (extractFlag(argv, "--harness") ?? spec.harness) : undefined;
  const cross = childH !== undefined && casefold(childH) !== casefold(dispatch.harness ?? "t3");
  const h = cross ? childH : dispatch.harness;
  const hosted = !cross && dispatch.hosted;
  const envId = extractFlag(argv, "--environment-id") ?? env.T3_ENVIRONMENT_ID;
  const { assets, explicitAssets, assetsUnavailable } = resolveCtxAssets(opts);
  const assetsFile = resolveAssetsFile(
    env,
    cwd,
    nonEmpty(opts.assetsFile ?? extractFlag(argv, "--assets")),
  );
  const path =
    h !== undefined || (!cross && nonEmpty(env.AO_DISCOVERY_FILE) !== undefined)
      ? safePath({ harness: h ?? "harness", environmentId: envId, env, cwd })
      : undefined;
  const found = readContextCapture(opts, path);
  const foreign = foreignProbeCache(opts, found, h);
  const now = opts.now ?? new Date();
  const { ex, conflict } = hosted
    ? resolveHostedCapture(
        dispatch,
        found,
        { env, cwd, environmentId: envId, assets, now, read: opts.readCache },
        !hasFlag(argv, "--available"),
      )
    : { ex: foreign ? undefined : found, conflict: undefined };
  const canon = canonicalProviderResolver(assets, h);
  const excl = scanFlag(argv, "--exclude-provider").values;
  return {
    argv,
    h,
    envId,
    path: foreign ? undefined : path,
    foreignProbeCache: foreign,
    ex,
    assets,
    assetsFile,
    explicitAssets,
    assetsUnavailable,
    canon,
    excl,
    env,
    cwd,
    now,
    cross,
    conflict,
    readInput: opts.readInput,
    attempted: opts.attempted === true || opts.stagedCache !== undefined,
    specAvail: spec.avail,
  };
}
export function admitDiscovery(opts: Parameters<typeof makeCtx>[0]): DiscoveryAdmission {
  const { command: cmd, argv } = opts;
  if (
    hasHelpFlag(argv) ||
    (!BRIDGE.has(cmd) && cmd !== "check") ||
    (cmd === "check" && hasFlag(argv, "--previous-discovery"))
  )
    return PASS;
  const av = extractFlag(argv, "--available");
  if (
    (av === undefined && !BRIDGE.has(cmd)) ||
    (av !== undefined && cmd === "select" && hasFlag(argv, "--override"))
  )
    return PASS;
  const ctx = makeCtx(opts);
  if (av === undefined) return admitOmitted(cmd, argv, ctx);
  const f = av.slice(1).trimStart();
  if (av.startsWith("@"))
    return (!GUARDED.has(cmd) && !AUTOSAVE.has(cmd)) || f === ""
      ? PASS
      : admitFile(cmd, f, AUTOSAVE.has(cmd), ctx);
  return GUARDED.has(cmd) ? explicitAdvisory(cmd, ctx, "admit_inline", csv(av), []) : PASS;
}
