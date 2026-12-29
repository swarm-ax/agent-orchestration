import { lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { strip, type YamlMap } from "../../core/yaml.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { deferNow } from "../shared/result.ts";
import { detectHarness } from "./followups-actions.ts";
import { hasInvalidGroupValues } from "./probe-inert.ts";
import { inspectCodexToml } from "./probe-toml.ts";

type Env = Readonly<Record<string, string | undefined>>;

const hasLocks = (group: YamlMap): boolean => {
  const locks = group.get("exhausted_models");
  return locks instanceof Map ? locks.size > 0 : locks !== undefined && locks !== null;
};

function checkGroups(pool: YamlMap): void {
  const groups = pool.get("groups") ?? [];
  if (
    !Array.isArray(groups) ||
    groups.some((g) => !(g instanceof Map) || g.get("status") !== "ok" || hasLocks(g)) ||
    hasInvalidGroupValues([pool])
  )
    deferNow("provider quota refresh needs Python");
}

// Absence of the account directory proves the sampling result without opening a credential.
function checkCapabilityPool(pool: YamlMap, env: Env, home?: string): void {
  const id = pool.get("id");
  if (typeof id !== "string" || pool.has("probe") || pool.get("status") === "exhausted")
    deferNow("provider sampling needs Python");
  checkGroups(pool);
  const kind = id.toLowerCase();
  if (kind === "antigravity") deferNow("provider sampling needs Python");
  if (kind !== "codex" && kind !== "claude") return;
  if (
    home === undefined ||
    !isAbsolute(home) ||
    env.CODEX_HOME !== undefined ||
    env.CLAUDE_CONFIG_DIR !== undefined ||
    detectHarness(env) === undefined ||
    detectHarness(env) === "codex" ||
    pool.has("pay_per_use") ||
    pool.get("policy") === "avoid"
  )
    deferNow("provider sampling needs Python");
  const dir = `${home}/.${kind}`;
  if (lstatSync(dir, { throwIfNoEntry: false })) deferNow("configured provider needs Python");
}

export function checkUnscopedCapabilityProviders(assets: YamlMap, env: Env, home: string): void {
  const providers = assets.get("providers");
  if (Array.isArray(providers))
    for (const pool of providers) {
      if (!(pool instanceof Map)) deferNow("provider layout needs Python");
      checkCapabilityPool(pool, env, home);
    }
}

const STANDARD_TIERS = new Set(["default", "standard", "auto"]);
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readFastTierBytes(
  path: string,
): { kind: "missing" } | { kind: "error" } | { kind: "ok"; bytes: Buffer } {
  try {
    // Match the live probe before opening a potential FIFO or oversized file.
    const info = statSync(path);
    if (!info.isFile() || info.size > 1 << 20) return { kind: "error" };
    return { kind: "ok", bytes: readFileSync(path) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing" } : { kind: "error" };
  }
}

function hasLocalCatalogQuirks(assetsPath: string | undefined): boolean {
  if (assetsPath === undefined) return false;
  const localPath = join(dirname(resolve(assetsPath)), "catalog.local.yaml");
  if (lstatSync(localPath, { throwIfNoEntry: false }) === undefined) return false;
  const read = readFastTierBytes(localPath);
  if (read.kind === "missing") return false;
  if (read.kind === "error") return true;
  try {
    const text = UTF8_FATAL.decode(read.bytes);
    return text.includes("quirks") || text.includes("standard_service_tiers");
  } catch {
    return true;
  }
}

function hasBom(bytes: Buffer): boolean {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return true;
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return true;
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return true;
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    bytes[2] === 0xfe &&
    bytes[3] === 0xff
  );
}

/** `fastMode is True`; undefined where Python's JSON reader may accept other text. */
export function claudeFastMode(bytes: Buffer): boolean | undefined {
  if (hasBom(bytes)) return undefined;
  try {
    const parsed: unknown = JSON.parse(UTF8_FATAL.decode(bytes));
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).fastMode === true
    );
  } catch {
    return undefined;
  }
}

function isNonStandardTier(tier: string | undefined): boolean {
  if (tier === undefined || strip(tier) === "") return false;
  return !STANDARD_TIERS.has(casefold(strip(tier)));
}

// Invalid TOML has no fast tier; an uncertain recursion limit keeps the guard.
function hasCodexFastTier(raw: string): boolean {
  const result = inspectCodexToml(raw);
  if (result.kind === "defer") return true;
  if (result.kind === "none") return false;
  return isNonStandardTier(result.tier);
}

/** True when a Codex/Claude config file may set a non-standard fast tier (matches `_fast_provider_defaults`). */
export function hasFastTierDefault(
  path: string,
  backend: "codex" | "claude",
  assetsPath?: string,
): boolean {
  if (hasLocalCatalogQuirks(assetsPath)) return true;
  const read = readFastTierBytes(path);
  if (read.kind === "missing") return false;
  if (read.kind === "error") return true;
  if (backend === "claude") return claudeFastMode(read.bytes) !== false;
  let raw: string;
  try {
    raw = UTF8_FATAL.decode(read.bytes);
  } catch {
    return false;
  }
  return hasCodexFastTier(raw);
}
