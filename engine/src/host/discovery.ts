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

export type DiscoverySource = "cli" | "hook" | "file" | "declared" | "manual";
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
  | { ok: false; reason: string };

type Env = Readonly<Record<string, string | undefined>>;

export const DEFAULT_DISCOVERY_TTLS: Readonly<Record<DiscoverySource, number>> = {
  cli: 300,
  hook: 3600,
  file: 3600,
  declared: 3600,
  manual: 1800,
};

const SOURCES: ReadonlySet<string> = new Set(["cli", "hook", "file", "declared", "manual"]);
const MAX_BYTES = 1024 * 1024;
const { O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = fs.constants;
let writeSeq = 0;

const trimOpt = (v: string | undefined): string | undefined => pyStrip(v ?? "") || undefined;
const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const posInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const validSeg = (val: string, label: string): string => {
  if (!HARNESS_ID.test(val) || val.includes(".."))
    throw new Error(`invalid discovery ${label}: ${val}`);
  return val;
};

/** Extended harness detection (design §2.1): explicit, env override, then runtime signals. */
export function detectDiscoveryHarness(env: Env, explicit?: string): string | undefined {
  const direct = trimOpt(explicit) ?? trimOpt(env.AGENT_ORCHESTRATION_HARNESS);
  if (direct !== undefined) return direct;
  if (trimOpt(env.T3CODE_THREAD_ID) !== undefined) return "t3";
  if (trimOpt(env.CODEX_THREAD_ID) !== undefined) return "codex";
  if (trimOpt(env.CLAUDECODE) !== undefined) return "claude";
  const keys = Object.keys(env).filter((k) => trimOpt(env[k]) !== undefined);
  if (keys.some((k) => k.startsWith("ANTIGRAVITY_"))) return "antigravity";
  return keys.some((k) => k.startsWith("GEMINI_CLI")) ? "gemini" : undefined;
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
  const h = validSeg(opts.harness.trim(), "harness");
  const envId = trimOpt(opts.environmentId);
  const sfx = envId !== undefined ? `.${validSeg(envId, "environment_id")}` : "";
  const state =
    trimOpt(opts.env.XDG_STATE_HOME) ??
    join(trimOpt(opts.env.HOME) ?? homedir(), ".local", "state");
  return join(state, "agent-orchestration", "discovery", `${h}${sfx}.json`);
}

/** Source TTL with optional preferences.discovery.ttl_seconds override (int or per-source map). */
export function discoveryTtlSeconds(source: DiscoverySource, assets?: YamlMap): number {
  const cfg = assets === undefined ? undefined : preference(assets, "discovery.ttl_seconds");
  if (posInt(cfg)) return cfg;
  if (cfg instanceof Map && posInt(cfg.get(source))) return cfg.get(source) as number;
  return DEFAULT_DISCOVERY_TTLS[source];
}

/** Hash of provider IDs and active/avoid status (immune to routine probe updates). */
export function assetsProvidersHash(assets: YamlMap | undefined): string {
  const raw = assets?.get("providers");
  const rows: { id: string; avoid: boolean }[] = [];
  for (const e of Array.isArray(raw) ? (raw as unknown[]) : []) {
    const id: unknown = e instanceof Map ? e.get("id") : undefined;
    if (typeof id === "string" && id.trim() !== "")
      rows.push({ id: id.trim(), avoid: (e as YamlMap).get("policy") === "avoid" });
  }
  rows.sort((a, b) => casefold(a.id).localeCompare(casefold(b.id)));
  return createHash("sha256").update(JSON.stringify(rows), "utf8").digest("hex").slice(0, 16);
}

/** Secret-free extraction of providers and supported pairs from capabilities/discovery JSON. */
export function extractDiscoveryProviders(data: Record<string, unknown>): {
  providers: DiscoveryProvider[];
  pairs: string[];
} {
  const providers: DiscoveryProvider[] = [];
  const pairs: string[] = [];
  for (const e of Array.isArray(data.providers) ? (data.providers as unknown[]) : []) {
    if (!isRec(e)) continue;
    const rawId = e.providerInstanceId ?? e.id;
    if (typeof rawId !== "string" || rawId.trim() === "") continue;
    const id = rawId.trim();
    const flag =
      typeof e.canRunChildTask === "boolean"
        ? e.canRunChildTask
        : typeof e.can_run_child === "boolean" && e.can_run_child;
    const canRun = flag && e.disabled !== true && e.enabled !== false;
    const models = Array.isArray(e.models)
      ? (e.models as unknown[])
          .map((m): unknown => (isRec(m) ? m.id : m))
          .filter((m): m is string => typeof m === "string" && m.trim() !== "")
          .map((m) => m.trim())
      : [];
    providers.push({ id, can_run_child: canRun, canRunChildTask: canRun, models });
    if (canRun) for (const m of models) pairs.push(`${id}:${m}`);
  }
  return { providers, pairs };
}

/** Parse `--available @file` payload as orch.py `_expand_available` / `_t3_available_pairs` does. */
export function parseAvailableFileContent(pathLabel: string, text: string): ParsedAvailableFile {
  const s = text.trimStart();
  let data: unknown;
  let ok = false;
  try {
    data = JSON.parse(text);
    ok = true;
  } catch {
    ok = false;
  }
  if ((s.startsWith("{") || s.startsWith("[")) && !ok)
    return { ok: false, reason: `${pathLabel} (not valid JSON)` };
  if (ok && isRec(data) && Array.isArray(data.providers)) {
    const { providers, pairs } = extractDiscoveryProviders(data);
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
  const cache: DiscoveryCache = {
    schema: 1,
    harness: validSeg(opts.harness.trim(), "harness"),
    source: opts.source,
    verified: opts.source !== "manual",
    captured_at: (opts.now ?? new Date()).toISOString(),
    ttl_seconds: opts.ttlSeconds ?? discoveryTtlSeconds(opts.source, opts.assets),
    assets_providers_hash: assetsProvidersHash(opts.assets),
    providers,
    pairs,
  };
  if (envId !== undefined) cache.environment_id = validSeg(envId, "environment_id");
  return cache;
}

/** Whether cache is within TTL and matches current assets_providers_hash. */
export function isDiscoveryCacheFresh(
  cache: DiscoveryCache,
  opts: { now?: Date | undefined; assets?: YamlMap | undefined } = {},
): boolean {
  const ms = Date.parse(cache.captured_at);
  if (!Number.isFinite(ms) || cache.ttl_seconds <= 0) return false;
  if ((opts.now ?? new Date()).getTime() - ms > cache.ttl_seconds * 1000) return false;
  return (
    opts.assets === undefined || cache.assets_providers_hash === assetsProvidersHash(opts.assets)
  );
}

/** Read a discovery cache file without following symlinks or blocking on special files. */
export function readDiscoveryCache(path: string): DiscoveryCache | undefined {
  let fd: number;
  try {
    fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > MAX_BYTES) return undefined;
    const raw: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (
      !isRec(raw) ||
      raw.schema !== 1 ||
      !Array.isArray(raw.providers) ||
      typeof raw.harness !== "string" ||
      !HARNESS_ID.test(raw.harness) ||
      typeof raw.source !== "string" ||
      !SOURCES.has(raw.source) ||
      typeof raw.verified !== "boolean" ||
      typeof raw.captured_at !== "string" ||
      !Number.isFinite(Date.parse(raw.captured_at)) ||
      !posInt(raw.ttl_seconds) ||
      typeof raw.assets_providers_hash !== "string"
    )
      return undefined;
    const { providers, pairs } = extractDiscoveryProviders(raw);
    const cache: DiscoveryCache = {
      schema: 1,
      harness: raw.harness,
      source: raw.source as DiscoverySource,
      verified: raw.verified,
      captured_at: raw.captured_at,
      ttl_seconds: raw.ttl_seconds,
      assets_providers_hash: raw.assets_providers_hash,
      providers,
      pairs,
    };
    if (typeof raw.environment_id === "string" && HARNESS_ID.test(raw.environment_id))
      cache.environment_id = raw.environment_id;
    return cache;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** Atomic 0600 write of a discovery cache file (temp file in same directory + renameSync). */
export function writeDiscoveryCache(path: string, cache: DiscoveryCache): void {
  const dir = dirname(path);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.discovery.${process.pid}.${++writeSeq}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, JSON.stringify(cache, null, 2) + "\n", "utf8");
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, path);
  } catch (err) {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}
