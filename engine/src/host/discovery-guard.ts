import * as fs from "node:fs";
import { resolve } from "node:path";

import { ASSETS_ENV, assetsPath, loadAssets, type ReadBytes } from "../core/entry.ts";
import type { YamlMap } from "../core/yaml.ts";
import { casefold } from "../plan-catalog/states.ts";
import { checkDiscoveryIntegrity, type DiscoveryIntegrityIssue } from "./discovery-integrity.ts";
import {
  buildDiscoveryCache,
  detectDiscoveryHarness,
  discoveryCachePath,
  isDiscoveryCacheFresh,
  parseAvailableFileContent,
  readDiscoveryCache,
  writeDiscoveryCache,
  type DiscoveryCache,
} from "./discovery.ts";

export type AdmissionState = "pending" | "admitted" | "held";
export type AdmissionEvent =
  | "admit_inline"
  | "admit_file"
  | "admit_cache"
  | "hold_missing_cache"
  | "hold_subset_omission"
  | "hold_sibling_omission"
  | "hold_cache_regression"
  | "hold_invalid_input";

const EMPTY_TRANSITIONS: Record<AdmissionEvent, AdmissionState | null> = {
  admit_inline: null,
  admit_file: null,
  admit_cache: null,
  hold_missing_cache: null,
  hold_subset_omission: null,
  hold_sibling_omission: null,
  hold_cache_regression: null,
  hold_invalid_input: null,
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
    hold_invalid_input: "held",
  },
  admitted: EMPTY_TRANSITIONS,
  held: EMPTY_TRANSITIONS,
} as const satisfies Record<AdmissionState, Record<AdmissionEvent, AdmissionState | null>>;

export type AdmissionTransition =
  | { ok: true; state: AdmissionState }
  | { ok: false; error: "illegal-transition"; state: AdmissionState; event: AdmissionEvent };

export function transitionAdmission(s: AdmissionState, e: AdmissionEvent): AdmissionTransition {
  const next: AdmissionState | null = DISCOVERY_ADMISSION_TRANSITIONS[s][e];
  return next === null
    ? { ok: false, error: "illegal-transition", state: s, event: e }
    : { ok: true, state: next };
}

type HeldEvent =
  | "hold_missing_cache"
  | "hold_subset_omission"
  | "hold_sibling_omission"
  | "hold_cache_regression"
  | "hold_invalid_input";
export type DiscoveryEnv = Readonly<Record<string, string | undefined>>;
export type DiscoveryAdmission =
  | {
      kind: "admitted";
      state: "admitted";
      event: "admit_inline" | "admit_file" | "admit_cache";
      pairs?: string[] | undefined;
      cachePath?: string | undefined;
      offlineNote?: string | undefined;
    }
  | { kind: "held"; state: "held"; event: HeldEvent; exitCode: 1; stdout: string; stderr: string }
  | { kind: "passthrough" };

const MAX_BYTES = 1024 * 1024;
const { O_NONBLOCK, O_RDONLY } = fs.constants;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const BRIDGE_DISCOVERY_COMMANDS: ReadonlySet<string> = new Set(
  "select launch escalate defer exhaust rebalance land-check followups probe pause board report review-round".split(
    " ",
  ),
);
export const GUARDED_DISCOVERY_COMMANDS: ReadonlySet<string> = new Set([
  "select",
  "launch",
  "escalate",
  "land-check",
]);
export const AUTOSAVE_DISCOVERY_COMMANDS: ReadonlySet<string> = new Set(["check", "probe"]);
const SKIP_OMITTED: Readonly<Record<string, string>> = {
  select: "--override",
  defer: "--user-hold",
  launch: "--check-brief",
  probe: "--init",
};

export function hasFlag(argv: readonly string[], name: string): boolean {
  const pfx = `${name}=`;
  for (const t of argv) {
    if (t === "--") return false;
    if (t === name || t.startsWith(pfx)) return true;
  }
  return false;
}
export const hasHelpFlag = (argv: readonly string[]): boolean =>
  hasFlag(argv, "-h") || hasFlag(argv, "--help");

function extractAllFlags(argv: readonly string[], name: string): string[] {
  const pfx = `${name}=`;
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? "";
    if (t === "--") break;
    if (t === name) {
      const next = argv[++i];
      if (next !== undefined) out.push(next);
    } else if (t.startsWith(pfx)) out.push(t.slice(pfx.length));
  }
  return out;
}
export const extractFlag = (argv: readonly string[], name: string): string | undefined =>
  extractAllFlags(argv, name).at(-1);

export const missingCacheAction = (h: string | undefined): string =>
  `action: refresh ${h ?? "harness"} discovery once (save discovery output and run scripts/orch discover --harness ${h ?? "harness"} --from <file>), then rerun`;

export const formatIntegrityIssues = (issues: readonly DiscoveryIntegrityIssue[]): string =>
  issues.flatMap((i) => [`error: ${i.message}`, `action: ${i.action}`]).join("\n") + "\n";

export function canonicalProviderResolver(
  assets: YamlMap | undefined,
  harness: string | undefined,
): (id: string) => string {
  const map = new Map<string, string>();
  const add = (a: unknown, id: string): void => {
    if (typeof a === "string" && a.trim() !== "") map.set(casefold(a.trim()), id);
  };
  const raw = assets?.get("providers");
  for (const e of Array.isArray(raw) ? (raw as unknown[]) : []) {
    if (!(e instanceof Map)) continue;
    const id: unknown = e.get("id");
    if (typeof id !== "string" || id.trim() === "") continue;
    const tid = id.trim();
    map.set(casefold(tid), tid);
    const al: unknown = e.get("aliases");
    if (Array.isArray(al)) for (const a of al) add(a, tid);
    else if (al instanceof Map && harness !== undefined) {
      const sc: unknown = al.get(harness) ?? al.get(casefold(harness));
      for (const a of typeof sc === "string" ? [sc] : Array.isArray(sc) ? sc : []) add(a, tid);
    }
  }
  return (id: string): string => map.get(casefold(id.trim())) ?? id.trim();
}

function filterHarnessAllowlist(
  pairs: readonly string[],
  assets: YamlMap | undefined,
  harness: string | undefined,
  canon: (id: string) => string,
): string[] {
  const hs = assets?.get("harnesses");
  if (!(hs instanceof Map) || harness === undefined) return [...pairs];
  let allowed: Set<string> | undefined;
  for (const [k, v] of hs) {
    if (casefold(k) !== casefold(harness)) continue;
    const hp = v instanceof Map ? v.get("providers") : undefined;
    if (hp instanceof Map) allowed = new Set([...hp.keys()].map(casefold));
  }
  return allowed === undefined
    ? [...pairs]
    : pairs.filter(
        (p) => p.indexOf(":") > 0 && allowed.has(casefold(canon(p.slice(0, p.indexOf(":"))))),
      );
}

export function readBoundedUtf8File(filePath: string, cwd: string): string | undefined {
  let fd: number | undefined;
  try {
    const full = resolve(cwd, filePath);
    const info = fs.statSync(full);
    if (!info.isFile() || info.size > MAX_BYTES) return undefined;
    fd = fs.openSync(full, O_RDONLY | O_NONBLOCK);
    const fi = fs.fstatSync(fd);
    return fi.isFile() && fi.size <= MAX_BYTES ? utf8.decode(fs.readFileSync(fd)) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const READ_BYTES: ReadBytes = (p) => {
  try {
    const s = fs.statSync(p);
    return s.isFile() && s.size <= MAX_BYTES ? fs.readFileSync(p) : undefined;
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
    const home = env.HOME ?? "";
    const target =
      explicitPath !== undefined && explicitPath !== ""
        ? resolve(cwd, explicitPath)
        : home !== "" || (env[ASSETS_ENV] ?? "") !== ""
          ? assetsPath(env, home)
          : undefined;
    const loaded = target === undefined ? undefined : loadAssets(target, read ?? READ_BYTES);
    return loaded?.ok === true ? loaded.assets : undefined;
  } catch {
    return undefined;
  }
}

const holdWith = (event: HeldEvent, stdout: string): DiscoveryAdmission => {
  transitionAdmission("pending", event);
  return { kind: "held", state: "held", event, exitCode: 1, stdout, stderr: "" };
};

const issueEvent = (issues: readonly DiscoveryIntegrityIssue[]): HeldEvent =>
  issues[0]?.code === "subset_omission"
    ? "hold_subset_omission"
    : issues[0]?.code === "sibling_omission"
      ? "hold_sibling_omission"
      : "hold_cache_regression";

type Ctx = {
  harness: string | undefined;
  envId: string | undefined;
  cachePath: string | undefined;
  existing: DiscoveryCache | undefined;
  assets: YamlMap | undefined;
  canon: (id: string) => string;
  excludeProviders: readonly string[];
  env: DiscoveryEnv;
  cwd: string;
  now: Date;
};

function buildCtx(opts: {
  argv: readonly string[];
  env: DiscoveryEnv;
  cwd: string;
  assets?: YamlMap | undefined;
  assetsFile?: string | undefined;
  read?: ReadBytes | undefined;
  now?: Date | undefined;
}): Ctx {
  const { argv, env, cwd } = opts;
  const harness = detectDiscoveryHarness(env, extractFlag(argv, "--harness"));
  const envId = extractFlag(argv, "--environment-id") ?? env.T3_ENVIRONMENT_ID;
  const assets =
    opts.assets ??
    tryLoadAssetsMap(env, cwd, opts.assetsFile ?? extractFlag(argv, "--assets"), opts.read);
  const cachePath =
    harness !== undefined || (env.AO_DISCOVERY_FILE ?? "").trim() !== ""
      ? discoveryCachePath({ harness: harness ?? "harness", environmentId: envId, env, cwd })
      : undefined;
  return {
    harness,
    envId,
    cachePath,
    existing: cachePath !== undefined ? readDiscoveryCache(cachePath) : undefined,
    assets,
    canon: canonicalProviderResolver(assets, harness),
    excludeProviders: extractAllFlags(argv, "--exclude-provider"),
    env,
    cwd,
    now: opts.now ?? new Date(),
  };
}

function admitOmitted(command: string, argv: readonly string[], ctx: Ctx): DiscoveryAdmission {
  const skipFlag = SKIP_OMITTED[command];
  if (skipFlag !== undefined && hasFlag(argv, skipFlag)) return { kind: "passthrough" };
  const isFresh =
    ctx.existing !== undefined &&
    isDiscoveryCacheFresh(ctx.existing, { now: ctx.now, assets: ctx.assets });
  const offline = !isFresh && ctx.env.AO_OFFLINE === "1" && ctx.existing !== undefined;
  const usable = isFresh || offline ? ctx.existing : undefined;
  if (usable !== undefined && ctx.cachePath !== undefined) {
    const pairs = filterHarnessAllowlist(usable.pairs, ctx.assets, ctx.harness, ctx.canon);
    if (pairs.length > 0) {
      transitionAdmission("pending", "admit_cache");
      const note = offline
        ? `note: using expired ${ctx.harness ?? usable.harness} discovery cache under AO_OFFLINE=1\n`
        : undefined;
      return {
        kind: "admitted",
        state: "admitted",
        event: "admit_cache",
        cachePath: ctx.cachePath,
        pairs,
        ...(note !== undefined ? { offlineNote: note } : {}),
      };
    }
  }
  return command === "select"
    ? holdWith("hold_missing_cache", missingCacheAction(ctx.harness) + "\n")
    : { kind: "passthrough" };
}

function admitFile(rawFile: string, autoSave: boolean, ctx: Ctx): DiscoveryAdmission {
  const text = readBoundedUtf8File(rawFile, ctx.cwd);
  const parsed = text === undefined ? undefined : parseAvailableFileContent(rawFile, text);
  if (parsed === undefined || !parsed.ok) return { kind: "passthrough" };
  const base = {
    assets: ctx.assets,
    existingCache: ctx.existing,
    now: ctx.now,
    excludeProviders: ctx.excludeProviders,
    canonicalProvider: ctx.canon,
  };
  const harness = parsed.capabilities
    ? (ctx.harness ?? ctx.existing?.harness ?? "t3")
    : ctx.harness;
  const candidate =
    parsed.capabilities && parsed.providers !== undefined
      ? buildDiscoveryCache({
          harness: harness ?? "t3",
          environmentId: ctx.envId,
          source: "file",
          providers: parsed.providers,
          assets: ctx.assets,
          now: ctx.now,
        })
      : undefined;
  const res = checkDiscoveryIntegrity(
    candidate !== undefined
      ? { ...base, harness, candidate, forCacheWrite: autoSave }
      : { ...base, harness, offeredPairs: parsed.pairs },
  );
  if (!res.ok) return holdWith(issueEvent(res.issues), formatIntegrityIssues(res.issues));
  if (candidate !== undefined && autoSave && ctx.cachePath !== undefined)
    writeDiscoveryCache(ctx.cachePath, candidate);
  transitionAdmission("pending", "admit_file");
  return { kind: "admitted", state: "admitted", event: "admit_file", pairs: parsed.pairs };
}

export function admitDiscovery(opts: {
  command: string;
  argv: readonly string[];
  env: DiscoveryEnv;
  cwd: string;
  assets?: YamlMap | undefined;
  assetsFile?: string | undefined;
  read?: ReadBytes | undefined;
  now?: Date | undefined;
}): DiscoveryAdmission {
  const { command, argv } = opts;
  if (hasHelpFlag(argv)) return { kind: "passthrough" };
  const inBridge = BRIDGE_DISCOVERY_COMMANDS.has(command);
  const guarded = GUARDED_DISCOVERY_COMMANDS.has(command);
  const autoSave = AUTOSAVE_DISCOVERY_COMMANDS.has(command);
  if (!inBridge && !guarded && !autoSave) return { kind: "passthrough" };
  const available = extractFlag(argv, "--available");
  if (available === undefined && !inBridge) return { kind: "passthrough" };
  const ctx = buildCtx(opts);
  if (available === undefined) return admitOmitted(command, argv, ctx);
  if (available.startsWith("@")) {
    const filePath = available.slice(1).trimStart();
    return (!guarded && !autoSave) || filePath === ""
      ? { kind: "passthrough" }
      : admitFile(filePath, autoSave, ctx);
  }
  if (!guarded) return { kind: "passthrough" };
  const res = checkDiscoveryIntegrity({
    harness: ctx.harness,
    assets: ctx.assets,
    existingCache: ctx.existing,
    now: ctx.now,
    offeredPairs: available
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean),
    excludeProviders: ctx.excludeProviders,
    canonicalProvider: ctx.canon,
  });
  if (!res.ok) return holdWith(issueEvent(res.issues), formatIntegrityIssues(res.issues));
  transitionAdmission("pending", "admit_inline");
  return { kind: "admitted", state: "admitted", event: "admit_inline" };
}
