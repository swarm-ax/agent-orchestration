import * as fs from "node:fs";
import { resolve } from "node:path";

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
    ? ({ ok: false, error: "illegal-transition", state: s, event: e } as const)
    : ({ ok: true, state: next } as const);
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
const { O_NONBLOCK, O_RDONLY } = fs.constants;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const BRIDGE = new Set(
  "select launch escalate defer exhaust rebalance land-check followups probe pause board report review-round".split(
    " ",
  ),
);
const GUARDED = new Set("select launch escalate land-check".split(" "));
const AUTOSAVE = new Set(["check", "probe"]);
const EXCLUDE_OK = new Set(["select", "launch"]);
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
export const formatIntegrityIssues = (
  issues: readonly DiscoveryIntegrityIssue[],
  cmd?: string,
  crossPath?: string,
): string =>
  issues
    .flatMap((i) => {
      const act =
        crossPath !== undefined && i.code === "subset_omission"
          ? `pass --available @${crossPath} (or include omitted: ${i.omitted.join(", ")}), or pass --exclude-provider <id> to narrow`
          : cmd === undefined ||
              EXCLUDE_OK.has(cmd) ||
              (i.code !== "subset_omission" && i.code !== "sibling_omission")
            ? i.action
            : i.code === "subset_omission"
              ? `rerun ${cmd} without --available to use full discovery (omitted: ${i.omitted.join(", ")})`
              : `include sibling account(s) (${i.omitted.join(", ")}) or refresh discovery and rerun ${cmd}`;
      return [`error: ${i.message}`, `action: ${act}`];
    })
    .join("\n") + "\n";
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
    fd = fs.openSync(full, O_RDONLY | O_NONBLOCK);
    const f = fs.fstatSync(fd);
    return f.isFile() && f.size <= MAX_BYTES ? fs.readFileSync(fd) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
export const readBoundedUtf8File = (filePath: string, cwd: string): string | undefined => {
  try {
    const b = readRegular(resolve(cwd, filePath));
    return b !== undefined ? utf8.decode(b) : undefined;
  } catch {
    return undefined;
  }
};
export function tryLoadAssetsMap(
  env: DiscoveryEnv,
  cwd: string,
  explicitPath?: string,
  read?: ReadBytes,
): YamlMap | undefined {
  try {
    const t =
      nonEmpty(explicitPath) !== undefined
        ? resolve(cwd, explicitPath as string)
        : (env.HOME ?? "") !== "" || nonEmpty(env[ASSETS_ENV]) !== undefined
          ? assetsPath(env, env.HOME ?? "")
          : undefined;
    const loaded = t === undefined ? undefined : loadAssets(t, read ?? readRegular);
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
const nonEmpty = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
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
function launchSpecMeta(
  argv: readonly string[],
  cwd: string,
): { avail?: string | string[]; harness?: string } {
  let spec: string | undefined;
  for (let i = 0; i < argv.length && spec === undefined; i++) {
    const t = argv[i] ?? "";
    if (t === "--") spec = argv[i + 1];
    else if (t.startsWith("-"))
      i += !t.includes("=") && !flagMatch(t, "--dry-run") && !flagMatch(t, "--json") ? 1 : 0;
    else spec = t;
  }
  try {
    const text = spec === undefined ? undefined : readBoundedUtf8File(spec, cwd);
    const doc = text === undefined ? undefined : parseYaml(text);
    if (!(doc instanceof Map)) return {};
    const av: unknown = doc.get("available");
    const list = Array.isArray(av)
      ? av.map(nonEmpty).filter((x): x is string => x !== undefined)
      : [];
    const avail = nonEmpty(av) ?? (list.length > 0 ? list : undefined);
    const harness = nonEmpty(doc.get("harness"));
    return {
      ...(avail !== undefined ? { avail } : {}),
      ...(harness !== undefined ? { harness } : {}),
    };
  } catch {
    return {};
  }
}

function runIntegrity(
  cmd: string,
  ctx: Ctx,
  harness: string | undefined,
  offeredPairs?: readonly string[],
  candidate?: disc.DiscoveryCache,
  forCacheWrite?: boolean,
): DiscoveryAdmission | undefined {
  const res = checkDiscoveryIntegrity({
    assets: ctx.assets,
    existingCache: ctx.ex,
    now: ctx.now,
    excludeProviders: ctx.excl,
    canonicalProvider: ctx.canon,
    harness,
    ...(offeredPairs !== undefined ? { offeredPairs } : {}),
    ...(candidate !== undefined ? { candidate, forCacheWrite } : {}),
  });
  if (res.ok) return undefined;
  const c = res.issues[0]?.code;
  const ev: HeldEvent =
    c === "subset_omission"
      ? "hold_subset_omission"
      : c === "sibling_omission"
        ? "hold_sibling_omission"
        : "hold_cache_regression";
  return holdWith(ev, formatIntegrityIssues(res.issues, cmd, ctx.cross ? ctx.path : undefined));
}
function skipOmitted(cmd: string, argv: readonly string[], ctx: Ctx): boolean {
  if (cmd === "defer") return hasFlag(argv, "--user-hold");
  if (cmd === "launch") return hasFlag(argv, "--check-brief") || ctx.cross;
  if (cmd === "probe") return hasFlag(argv, "--init");
  if (cmd === "exhaust")
    return (
      !["--self", "--complexity", "--risk", "--coordination"].some((f) => hasFlag(argv, f)) &&
      extractFlag(argv, "--role") !== "orchestrator"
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
  return admitWith("admit_cache", {
    cachePath: path,
    harness,
    pairs,
    ...(offline
      ? { offlineNote: `note: using expired ${harness} discovery cache under AO_OFFLINE=1\n` }
      : {}),
  });
}
function admitOmitted(cmd: string, argv: readonly string[], ctx: Ctx): DiscoveryAdmission {
  if (skipOmitted(cmd, argv, ctx)) return PASS;
  if (cmd === "launch" && ctx.specAvail !== undefined) {
    const sa = ctx.specAvail;
    return typeof sa === "string" && sa.startsWith("@")
      ? admitFile(cmd, sa.slice(1).trimStart(), false, ctx)
      : (runIntegrity(cmd, ctx, ctx.h, typeof sa === "string" ? csv(sa) : sa) ??
          admitWith("admit_inline"));
  }
  return (
    cacheHit(ctx) ??
    (cmd === "select" && !hasFlag(argv, "--override") && ctx.path !== undefined
      ? holdWith("hold_missing_cache", missingCacheAction(ctx.h) + "\n")
      : PASS)
  );
}
function admitFile(cmd: string, rawFile: string, autoSave: boolean, ctx: Ctx): DiscoveryAdmission {
  const text = readBoundedUtf8File(rawFile, ctx.cwd);
  const parsed = text === undefined ? undefined : disc.parseAvailableFileContent(rawFile, text);
  if (parsed === undefined || !parsed.ok) return PASS;
  const h = parsed.capabilities ? (ctx.h ?? ctx.ex?.harness ?? "t3") : ctx.h;
  const cand =
    parsed.capabilities && parsed.providers !== undefined
      ? disc.buildDiscoveryCache({
          harness: h ?? "t3",
          environmentId: ctx.envId,
          source: "file",
          providers: parsed.providers,
          assets: ctx.assets,
          now: ctx.now,
        })
      : undefined;
  const held =
    cand !== undefined
      ? runIntegrity(cmd, ctx, h, undefined, cand, autoSave)
      : runIntegrity(cmd, ctx, h, parsed.pairs);
  if (held !== undefined) return held;
  let offlineNote: string | undefined;
  if (cand !== undefined && autoSave && ctx.path !== undefined) {
    try {
      disc.writeDiscoveryCache(ctx.path, cand);
    } catch (err) {
      offlineNote = `note: could not save discovery cache to ${ctx.path} (${err instanceof Error ? err.message : String(err)}); continuing\n`;
    }
  }
  return admitWith("admit_file", {
    pairs: parsed.pairs,
    ...(offlineNote !== undefined ? { offlineNote } : {}),
  });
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
  const { command, argv, env, cwd } = opts;
  const sessionH = disc.detectDiscoveryHarness(env, opts.globalHarness);
  const spec = command === "launch" ? launchSpecMeta(argv, cwd) : {};
  const childH =
    command === "launch" ? (extractFlag(argv, "--harness") ?? spec.harness) : undefined;
  const cross =
    childH !== undefined &&
    (sessionH === undefined ? casefold(childH) !== "t3" : casefold(childH) !== casefold(sessionH));
  const h = cross ? childH : sessionH;
  const envId = extractFlag(argv, "--environment-id") ?? env.T3_ENVIRONMENT_ID;
  const assets =
    opts.assets ??
    tryLoadAssetsMap(env, cwd, opts.assetsFile ?? extractFlag(argv, "--assets"), opts.read);
  const path =
    h !== undefined || (!cross && (env.AO_DISCOVERY_FILE ?? "").trim() !== "")
      ? disc.discoveryCachePath({ harness: h ?? "harness", environmentId: envId, env, cwd })
      : undefined;
  return {
    h,
    envId,
    path,
    ex: path !== undefined ? disc.readDiscoveryCache(path) : undefined,
    assets,
    canon: canonicalProviderResolver(assets, h),
    excl: scanFlag(argv, "--exclude-provider").values,
    env,
    cwd,
    now: opts.now ?? new Date(),
    cross,
    specAvail: spec.avail,
  };
}
export function admitDiscovery(opts: Parameters<typeof makeCtx>[0]): DiscoveryAdmission {
  const { command, argv } = opts;
  const [inBridge, guarded, autoSave] = [
    BRIDGE.has(command),
    GUARDED.has(command),
    AUTOSAVE.has(command),
  ];
  if (hasHelpFlag(argv) || (!inBridge && !guarded && !autoSave)) return PASS;
  const av = extractFlag(argv, "--available");
  if (
    (av === undefined && !inBridge) ||
    (av !== undefined && command === "select" && hasFlag(argv, "--override"))
  )
    return PASS;
  const ctx = makeCtx(opts);
  if (av === undefined) return admitOmitted(command, argv, ctx);
  const f = av.slice(1).trimStart();
  return av.startsWith("@")
    ? (!guarded && !autoSave) || f === ""
      ? PASS
      : admitFile(command, f, autoSave, ctx)
    : guarded
      ? (runIntegrity(command, ctx, ctx.h, csv(av)) ?? admitWith("admit_inline"))
      : PASS;
}
