import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

import { pyStrip } from "../commands-plans/types.ts";
import { preference } from "../core/assets.ts";
import type { YamlMap } from "../core/yaml.ts";
import { casefold } from "../plan-catalog/states.ts";
import { HARNESS_ID } from "./text.ts";

export type DiscoverySource = "cli" | "hook" | "harness" | "file" | "declared" | "manual";
export type DiscoveryProvider = {
  id: string;
  can_run_child: boolean;
  canRunChildTask?: boolean;
  models: string[];
};
export type DiscoveryCache = {
  schema: 1;
  harness: string;
  environment_id?: string;
  source: DiscoverySource;
  verified: boolean;
  captured_at: string;
  ttl_seconds: number;
  assets_providers_hash: string;
  providers: DiscoveryProvider[];
  pairs: string[];
};
export type ParsedAvailableFile =
  | { ok: true; pairs: string[]; providers: DiscoveryProvider[] | undefined; capabilities: boolean }
  | { ok: false; reason: string; defer?: boolean };

type Env = Readonly<Record<string, string | undefined>>;

export const DEFAULT_DISCOVERY_TTLS: Readonly<Record<DiscoverySource, number>> = {
  cli: 300,
  hook: 86400,
  file: 86400,
  declared: 86400,
  harness: 86400,
  manual: 1800,
};

const SOURCES: ReadonlySet<string> = new Set([
  "cli",
  "hook",
  "harness",
  "file",
  "declared",
  "manual",
]);
const MAX_BYTES = 1024 * 1024;
const hasLongInt = (s: string): boolean => {
  let run = 0;
  for (let i = 0; i < s.length; i++) {
    run = s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57 ? run + 1 : 0;
    if (run > 4300) return true;
  }
  return false;
};
const { O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = fs.constants;
let writeSeq = 0;

export const trimOpt = (v: string | undefined): string | undefined => pyStrip(v ?? "") || undefined;
const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const posInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const pyTruthy = (v: unknown): boolean =>
  Array.isArray(v)
    ? v.length > 0
    : isRec(v)
      ? Object.keys(v).length > 0
      : v !== undefined && v !== null && v !== false && v !== 0 && v !== "";
const validSeg = (val: string, label: string): string => {
  if (!HARNESS_ID.test(val) || val.includes(".."))
    throw new Error(`invalid discovery ${label}: ${val}`);
  return val;
};

const readable = (stat: fs.Stats): boolean => stat.isFile() && stat.size <= MAX_BYTES;

/** Only an absent directory entry gets defaults. A dangling link must fail the target stat. */
export function readAssetsBytes(full: string): Uint8Array | undefined {
  const entry = fs.lstatSync(full, { throwIfNoEntry: false });
  if (entry === undefined) return undefined;
  if (!readable(entry.isSymbolicLink() ? fs.statSync(full) : entry))
    throw new Error("assets path is not readable");
  const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    if (!readable(fs.fstatSync(fd))) throw new Error("assets path is not readable");
    const bytes = fs.readFileSync(fd);
    if (bytes.length > MAX_BYTES) throw new Error("assets path is not readable");
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

/** Extended harness detection (design §2.1): explicit, env override, then runtime signals. */
export function detectDiscoveryHarness(env: Env, explicit?: string): string | undefined {
  const direct = trimOpt(explicit) ?? trimOpt(env.AGENT_ORCHESTRATION_HARNESS);
  if (direct !== undefined) return direct;
  if (trimOpt(env.T3CODE_THREAD_ID) !== undefined) return "t3";
  if (trimOpt(env.CODEX_THREAD_ID) !== undefined) return "codex";
  if (trimOpt(env.CLAUDECODE) !== undefined) return "claude";
  const keys = Object.keys(env).filter((k) => trimOpt(env[k]) !== undefined);
  return keys.some((k) => k.startsWith("ANTIGRAVITY_"))
    ? "antigravity"
    : keys.some((k) => k.startsWith("GEMINI_CLI"))
      ? "gemini"
      : undefined;
}

/** Cache path: AO_DISCOVERY_FILE or $XDG_STATE_HOME/agent-orchestration/discovery/<h>[.<env>].json. */
export function discoveryCachePath(opts: {
  harness: string;
  environmentId?: string | undefined;
  env: Env;
  cwd?: string | undefined;
}): string {
  const over = trimOpt(opts.env.AO_DISCOVERY_FILE);
  if (over !== undefined) return opts.cwd !== undefined ? resolve(opts.cwd, over) : resolve(over);
  const envId = trimOpt(opts.environmentId);
  const sfx = envId !== undefined ? `.${validSeg(envId, "environment_id")}` : "";
  const state =
    trimOpt(opts.env.XDG_STATE_HOME) ??
    join(trimOpt(opts.env.HOME) ?? homedir(), ".local", "state");
  return join(
    state,
    "agent-orchestration",
    "discovery",
    `${validSeg(opts.harness.trim(), "harness")}${sfx}.json`,
  );
}

/** Source TTL with optional preferences.discovery.ttl_seconds override; manual capped by verified TTLs. */
export function discoveryTtlSeconds(source: DiscoverySource, assets?: YamlMap): number {
  const cfg = assets === undefined ? undefined : preference(assets, "discovery.ttl_seconds");
  const get = (s: DiscoverySource): number =>
    posInt(cfg)
      ? cfg
      : cfg instanceof Map && posInt(cfg.get(s))
        ? (cfg.get(s) as number)
        : DEFAULT_DISCOVERY_TTLS[s];
  const ttl = get(source);
  return source !== "manual" ? ttl : Math.min(ttl, get("hook"), get("file"), get("declared"));
}

/** Hash of provider IDs and active/avoid status (immune to routine probe updates). */
export function assetsProvidersHash(assets: YamlMap | undefined): string {
  const rows: { id: string; avoid: boolean }[] = [];
  for (const e of Array.isArray(assets?.get("providers"))
    ? (assets.get("providers") as unknown[])
    : []) {
    const id: unknown = e instanceof Map ? e.get("id") : undefined;
    if (typeof id === "string" && id.trim() !== "")
      rows.push({ id: id.trim(), avoid: (e as YamlMap).get("policy") === "avoid" });
  }
  rows.sort((a, b) => casefold(a.id).localeCompare(casefold(b.id)));
  return createHash("sha256").update(JSON.stringify(rows), "utf8").digest("hex").slice(0, 16);
}

const hasBom = (v: unknown): boolean => typeof v === "string" && v.includes("\ufeff");

function isOddProvider(e: Record<string, unknown>, rawModels: readonly unknown[]): boolean {
  const pid = e.providerInstanceId;
  return (
    (Object.hasOwn(e, "providerInstanceId") && (typeof pid !== "string" || pid.trim() === "")) ||
    (e.models !== undefined && e.models !== null && !Array.isArray(e.models)) ||
    hasBom(pid) ||
    hasBom(e.id) ||
    rawModels.some(hasBom)
  );
}

function parseProviderEntry(
  e: Record<string, unknown>,
  strictT3: boolean,
): { provider?: DiscoveryProvider; odd: boolean } {
  const rawModels = Array.isArray(e.models)
    ? (e.models as unknown[]).map((m): unknown => (isRec(m) ? m.id : m))
    : [];
  if (strictT3 && isOddProvider(e, rawModels)) return { odd: true };
  const rawId = e.providerInstanceId ?? e.id;
  if (typeof rawId !== "string" || rawId.trim() === "") return { odd: false };
  const flag = strictT3
    ? e.canRunChildTask === true
    : typeof e.canRunChildTask === "boolean"
      ? e.canRunChildTask
      : e.can_run_child === true;
  const canRun = flag && !pyTruthy(e.disabled) && e.enabled !== false;
  const models = rawModels
    .filter((m): m is string => typeof m === "string" && m.trim() !== "")
    .map((m) => m.trim());
  return {
    provider: { id: rawId.trim(), can_run_child: canRun, canRunChildTask: canRun, models },
    odd: false,
  };
}

/** Secret-free extraction of providers and supported pairs from capabilities/discovery JSON. */
export function extractDiscoveryProviders(
  data: Record<string, unknown>,
  strictT3 = false,
): { providers: DiscoveryProvider[]; pairs: string[]; odd: boolean } {
  const providers: DiscoveryProvider[] = [];
  const pairs: string[] = [];
  let odd = false;
  for (const e of Array.isArray(data.providers) ? (data.providers as unknown[]) : []) {
    if (!isRec(e)) continue;
    const res = parseProviderEntry(e, strictT3);
    if (res.odd) odd = true;
    if (res.provider === undefined) continue;
    providers.push(res.provider);
    if (res.provider.can_run_child)
      for (const m of res.provider.models) pairs.push(`${res.provider.id}:${m}`);
  }
  return { providers, pairs, odd };
}

/** Parse `--available @file` payload as orch.py `_expand_available` / `_t3_available_pairs` does. */
/** Parse `--available @file` payload as orch.py `_expand_available` / `_t3_available_pairs` does. */
export function parseAvailableFileContent(pathLabel: string, text: string): ParsedAvailableFile {
  const looksJson = text.trimStart().startsWith("{") || text.trimStart().startsWith("[");
  let data: unknown;
  let ok = true;
  try {
    data = JSON.parse(text);
  } catch {
    ok = false;
  }
  if (looksJson && !ok)
    return text.includes("NaN") || text.includes("Infinity")
      ? { ok: false, reason: "discovery JSON may use Python NaN/Infinity", defer: true }
      : { ok: false, reason: `${pathLabel} (not valid JSON)` };
  if (ok && looksJson && hasLongInt(text))
    return { ok: false, reason: "discovery JSON has >4300-digit integer", defer: true };
  if (ok && isRec(data) && Array.isArray(data.providers)) {
    const { providers, pairs, odd } = extractDiscoveryProviders(data, true);
    if (odd) return { ok: false, reason: "capabilities JSON has odd provider shape", defer: true };
    return pairs.length === 0
      ? {
          ok: false,
          reason: `${pathLabel} (capabilities JSON lists no provider that can run a child task)`,
        }
      : { ok: true, pairs, providers, capabilities: true };
  }
  const pairs = text
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .split("\n")
    .flatMap((l) => (l.includes("#") ? l.slice(0, l.indexOf("#")) : l).split(","))
    .map((p) => p.trim())
    .filter((t) => t !== "");
  return { ok: true, pairs, providers: undefined, capabilities: false };
}

/** Build a normalized, secret-free DiscoveryCache record. */
export function buildDiscoveryCache(opts: {
  harness: string;
  environmentId?: string | undefined;
  source: DiscoverySource;
  providers: readonly DiscoveryProvider[];
  assets?: YamlMap | undefined;
  now?: Date | undefined;
  ttlSeconds?: number | undefined;
}): DiscoveryCache {
  const { providers, pairs } = extractDiscoveryProviders({ providers: opts.providers });
  const envId = trimOpt(opts.environmentId);
  return {
    schema: 1,
    harness: validSeg(opts.harness.trim(), "harness"),
    ...(envId !== undefined ? { environment_id: validSeg(envId, "environment_id") } : {}),
    source: opts.source,
    verified: opts.source !== "manual",
    captured_at: (opts.now ?? new Date()).toISOString(),
    ttl_seconds: opts.ttlSeconds ?? discoveryTtlSeconds(opts.source, opts.assets),
    assets_providers_hash: assetsProvidersHash(opts.assets),
    providers,
    pairs,
  };
}

/** Whether cache is within TTL and matches current assets_providers_hash. */
export function isDiscoveryCacheFresh(
  cache: DiscoveryCache,
  opts: { now?: Date | undefined; assets?: YamlMap | undefined } = {},
): boolean {
  const ms = Date.parse(cache.captured_at);
  return (
    Number.isFinite(ms) &&
    cache.ttl_seconds > 0 &&
    (opts.now ?? new Date()).getTime() - ms <= cache.ttl_seconds * 1000 &&
    (opts.assets === undefined || cache.assets_providers_hash === assetsProvidersHash(opts.assets))
  );
}

const validCacheShape = (r: Record<string, unknown>): boolean =>
  r.schema === 1 &&
  Array.isArray(r.providers) &&
  typeof r.harness === "string" &&
  HARNESS_ID.test(r.harness) &&
  typeof r.source === "string" &&
  SOURCES.has(r.source) &&
  typeof r.verified === "boolean" &&
  typeof r.captured_at === "string" &&
  Number.isFinite(Date.parse(r.captured_at)) &&
  posInt(r.ttl_seconds) &&
  typeof r.assets_providers_hash === "string";

/** Read a discovery cache file without following symlinks or opening special files (FIFOs). */
export function readDiscoveryCache(
  path: string,
  read?: (path: string, noFollow: boolean) => Buffer | undefined,
): DiscoveryCache | undefined {
  let fd: number | undefined;
  try {
    let raw: unknown;
    if (read !== undefined) {
      const bytes = read(path, true);
      if (bytes === undefined || bytes.length > MAX_BYTES) return undefined;
      raw = JSON.parse(bytes.toString("utf8"));
    } else {
      const info = fs.lstatSync(path);
      if (!info.isFile() || info.size > MAX_BYTES) return undefined;
      fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      const fInfo = fs.fstatSync(fd);
      if (!fInfo.isFile() || fInfo.size > MAX_BYTES) return undefined;
      raw = JSON.parse(fs.readFileSync(fd, "utf8"));
    }
    if (!isRec(raw) || !validCacheShape(raw)) return undefined;
    const { providers, pairs } = extractDiscoveryProviders(raw);
    const envId =
      typeof raw.environment_id === "string" && HARNESS_ID.test(raw.environment_id)
        ? raw.environment_id
        : undefined;
    return {
      schema: 1,
      harness: raw.harness as string,
      ...(envId !== undefined ? { environment_id: envId } : {}),
      source: raw.source as DiscoverySource,
      verified: raw.verified as boolean,
      captured_at: raw.captured_at as string,
      ttl_seconds: raw.ttl_seconds as number,
      assets_providers_hash: raw.assets_providers_hash as string,
      providers,
      pairs,
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export const discoveryRejectionPath = (cachePath: string): string => cachePath + ".hook-rejection";

/** Atomic 0600 write of a discovery cache file (temp file in same directory + renameSync). */
export function writeDiscoveryCache(path: string, cache: DiscoveryCache): void {
  writeDiscoveryText(path, JSON.stringify(cache, null, 2) + "\n");
  try {
    const rejection = discoveryRejectionPath(path);
    const prior = fs.lstatSync(rejection, { throwIfNoEntry: false });
    if (prior !== undefined && prior.mtimeMs <= fs.lstatSync(path).mtimeMs)
      fs.unlinkSync(rejection);
  } catch {
    // A successful cache write supersedes older rejection notes even if cleanup fails.
  }
}

export function writeDiscoveryText(path: string, text: string): void {
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.discovery.${process.pid}.${++writeSeq}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, text, "utf8");
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, path);
  } catch (err) {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
