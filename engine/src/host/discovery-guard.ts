import * as fs from "node:fs";
import { join, resolve } from "node:path";

import { ASSETS_ENV, assetsPath, loadAssets, type ReadBytes } from "../core/entry.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { casefold } from "../plan-catalog/states.ts";
import { checkDiscoveryIntegrity, type DiscoveryIntegrityIssue } from "./discovery-integrity.ts";
import * as disc from "./discovery.ts";

export type AdmissionState = "pending" | "admitted" | "held";
type HeldEvent =
  | "hold_missing_cache"
  | "hold_subset_omission"
  | "hold_sibling_omission"
  | "hold_cache_regression";
export type AdmissionEvent = "admit_inline" | "admit_file" | "admit_cache" | HeldEvent;
const NONE: Record<AdmissionEvent, AdmissionState | null> = {
  admit_inline: null,
  admit_file: null,
  admit_cache: null,
  hold_missing_cache: null,
  hold_subset_omission: null,
  hold_sibling_omission: null,
  hold_cache_regression: null,
};
export const DISCOVERY_ADMISSION_TRANSITIONS = {
  pending: {
    admit_inline: "admitted",
    admit_file: "admitted",
    admit_cache: "admitted",
    hold_missing_cache: "held",
    hold_subset_omission: "held",
    hold_sibling_omission: "held",
    hold_cache_regression: "held",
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
    }
  | { kind: "held"; state: "held"; event: HeldEvent; exitCode: 1; stdout: string; stderr: string }
  | { kind: "passthrough" };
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
export const missingCacheAction = (h: string | undefined): string =>
  `action: refresh ${h ?? "harness"} discovery once (save discovery output and run scripts/orch discover --harness ${h ?? "harness"} --from <file>), then rerun`;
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
  for (const [k, v] of hs)
    if (casefold(k) === casefold(h)) hp = v instanceof Map ? v.get("providers") : undefined;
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
export function readBoundedUtf8File(filePath: string, cwd: string): string | undefined {
  try {
    const b = readRegular(resolve(cwd, filePath));
    return b !== undefined ? utf8.decode(b) : undefined;
  } catch {
    return undefined;
  }
}
export function tryLoadAssetsMap(
  env: DiscoveryEnv,
  cwd: string,
  explicitPath?: string,
  read?: ReadBytes,
): YamlMap | undefined {
  try {
    const exp = nonEmpty(explicitPath);
    const rd = read ?? readRegular;
    if (exp !== undefined) {
      const home = exp.startsWith("~/") ? nonEmpty(env.HOME) : undefined;
      const t = !exp.startsWith("~")
        ? resolve(cwd, exp)
        : home !== undefined
          ? resolve(cwd, join(home, exp.slice(2)))
          : undefined;
      const bytes = t !== undefined ? rd(t) : undefined;
      const loaded =
        t !== undefined && bytes !== undefined ? loadAssets(t, () => bytes) : undefined;
      return loaded?.ok === true ? loaded.assets : undefined;
    }
    const t =
      (env.HOME ?? "") !== "" || nonEmpty(env[ASSETS_ENV]) !== undefined
        ? assetsPath(env, env.HOME ?? "")
        : undefined;
    const loaded = t === undefined ? undefined : loadAssets(t, rd);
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
function runIntegrity(
  cmd: string,
  ctx: Ctx,
  opts: Parameters<typeof checkDiscoveryIntegrity>[0] & { fromSpec?: boolean | undefined },
): DiscoveryAdmission | undefined {
  const res = checkDiscoveryIntegrity({
    assets: ctx.assets,
    existingCache: ctx.ex,
    now: ctx.now,
    excludeProviders: ctx.excl,
    canonicalProvider: ctx.canon,
    ...opts,
  });
  if (res.ok) return undefined;
  if (!GUARDED.has(cmd))
    return admitWith("admit_file", {
      pairs: [...(opts.offeredPairs ?? opts.candidate?.pairs ?? [])],
      offlineNote: `note: skipped saving discovery cache (${res.issues.map((i) => i.message).join("; ")})\n`,
    });
  const c = res.issues[0]?.code;
  const ev: HeldEvent =
    c === "subset_omission"
      ? "hold_subset_omission"
      : c === "sibling_omission"
        ? "hold_sibling_omission"
        : "hold_cache_regression";
  return holdWith(
    ev,
    formatIntegrityIssues(res.issues, cmd, ctx.cross ? ctx.path : undefined, opts.fromSpec),
  );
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
function cacheHit(ctx: Ctx): DiscoveryAdmission | undefined {
  const { ex, path } = ctx;
  if (ex === undefined || path === undefined) return undefined;
  const fresh = disc.isDiscoveryCacheFresh(ex, { now: ctx.now, assets: ctx.assets });
  const offline =
    !fresh &&
    ctx.env.AO_OFFLINE === "1" &&
    (ctx.assets === undefined || ex.assets_providers_hash === disc.assetsProvidersHash(ctx.assets));
  const pairs = fresh || offline ? filterAllowlist(ex.pairs, ctx.assets, ctx.h, ctx.canon) : [];
  if (pairs.length === 0) return undefined;
  const harness = ctx.h ?? ex.harness;
  const offlineNote = offline
    ? `note: using expired ${harness} discovery cache under AO_OFFLINE=1\n`
    : undefined;
  return admitWith("admit_cache", { cachePath: path, harness, pairs, offlineNote });
}
function admitOmitted(cmd: string, argv: readonly string[], ctx: Ctx): DiscoveryAdmission {
  if (cmd === "launch" && !hasFlag(argv, "--check-brief") && ctx.specAvail !== undefined) {
    const sa = ctx.specAvail;
    if (typeof sa === "string" && sa.startsWith("@"))
      return admitFile(cmd, sa.slice(1).trimStart(), false, ctx, true);
    const offeredPairs = typeof sa === "string" ? csv(sa) : sa;
    return (
      runIntegrity(cmd, ctx, { harness: ctx.h, offeredPairs, fromSpec: true }) ??
      admitWith("admit_inline")
    );
  }
  if (skipOmitted(cmd, argv, ctx)) return PASS;
  return (
    cacheHit(ctx) ??
    (cmd === "select" && !hasFlag(argv, "--override") && ctx.path !== undefined
      ? holdWith("hold_missing_cache", missingCacheAction(ctx.h) + "\n")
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
function admitFile(
  cmd: string,
  rawFile: string,
  autoSave: boolean,
  ctx: Ctx,
  fromSpec?: boolean,
): DiscoveryAdmission {
  const text = readBoundedUtf8File(rawFile, ctx.cwd);
  const parsed = text === undefined ? undefined : disc.parseAvailableFileContent(rawFile, text);
  if (parsed === undefined || !parsed.ok) {
    if (!autoSave) return PASS;
    const reason = parsed === undefined ? `cannot read ${rawFile}` : parsed.reason;
    return admitWith("admit_file", {
      offlineNote: `note: skipped saving discovery cache (${reason})\n`,
    });
  }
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
  const held = runIntegrity(cmd, ctx, {
    harness: h,
    fromSpec,
    ...(cand !== undefined
      ? { candidate: cand, forCacheWrite: autoSave }
      : {
          offeredPairs: parsed.pairs,
          ...(unrunnable.length > 0 ? { excludeProviders: [...ctx.excl, ...unrunnable] } : {}),
        }),
  });
  if (held !== undefined) return held;
  const offlineNote = autoSave ? autoSaveNote(ctx, cand) : undefined;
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
function makeCtx(opts: {
  command: string;
  argv: readonly string[];
  env: DiscoveryEnv;
  cwd: string;
  globalHarness?: string | undefined;
  assets?: YamlMap | undefined;
  assetsFile?: string | undefined;
  read?: ReadBytes | undefined;
  now?: Date | undefined;
}) {
  const { command: cmd, argv, env, cwd } = opts;
  const sessionH = disc.detectDiscoveryHarness(env, opts.globalHarness);
  const spec = cmd === "launch" ? launchSpecMeta(argv, cwd) : {};
  const childH = cmd === "launch" ? (extractFlag(argv, "--harness") ?? spec.harness) : undefined;
  const cross = childH !== undefined && casefold(childH) !== casefold(sessionH ?? "t3");
  const h = cross ? childH : sessionH;
  const envId = extractFlag(argv, "--environment-id") ?? env.T3_ENVIRONMENT_ID;
  const { assets, explicitAssets, assetsUnavailable } = resolveCtxAssets(opts);
  const path =
    h !== undefined || (!cross && nonEmpty(env.AO_DISCOVERY_FILE) !== undefined)
      ? safePath({ harness: h ?? "harness", environmentId: envId, env, cwd })
      : undefined;
  const ex = path !== undefined ? disc.readDiscoveryCache(path) : undefined;
  const canon = canonicalProviderResolver(assets, h);
  const excl = scanFlag(argv, "--exclude-provider").values;
  const now = opts.now ?? new Date();
  return {
    h,
    envId,
    path,
    ex,
    assets,
    explicitAssets,
    assetsUnavailable,
    canon,
    excl,
    env,
    cwd,
    now,
    cross,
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
  return GUARDED.has(cmd)
    ? (runIntegrity(cmd, ctx, { harness: ctx.h, offeredPairs: csv(av) }) ??
        admitWith("admit_inline"))
    : PASS;
}
