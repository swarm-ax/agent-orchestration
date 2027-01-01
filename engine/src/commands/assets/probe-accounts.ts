import { lstatSync } from "node:fs";
import { dirname } from "node:path";

import type { YamlMap } from "../../core/yaml.ts";
import { opened } from "../board/tick-pools.ts";
import { pyJoin } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import { detectHarness } from "./followups-actions.ts";
import { hasInvalidGroupValues } from "./probe-inert.ts";
import { probeAccountSetting, type ProbeCaller } from "./probe-paths.ts";
import { inspectCodexToml } from "./probe-toml.ts";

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
function checkCapabilityPool(pool: YamlMap, caller: ProbeCaller): void {
  const id = pool.get("id");
  if (typeof id !== "string" || pool.has("probe") || pool.get("status") === "exhausted")
    deferNow("provider sampling needs Python");
  checkGroups(pool);
  const kind = id.toLowerCase();
  if (kind === "antigravity") deferNow("provider sampling needs Python");
  if (kind !== "codex" && kind !== "claude") return;
  const harness = detectHarness(caller.env);
  if (
    harness === undefined ||
    harness === "codex" ||
    pool.has("pay_per_use") ||
    pool.get("policy") === "avoid"
  )
    deferNow("provider sampling needs Python");
  const dir = caller.userPath(probeAccountSetting(kind, undefined, caller.env)).raw;
  if (lstatSync(dir, { throwIfNoEntry: false })) deferNow("configured provider needs Python");
}

export function checkUnscopedCapabilityProviders(assets: YamlMap, caller: ProbeCaller): void {
  const providers = assets.get("providers");
  if (Array.isArray(providers))
    for (const pool of providers) {
      if (!(pool instanceof Map)) deferNow("provider layout needs Python");
      checkCapabilityPool(pool, caller);
    }
}

const STANDARD_TIERS = new Set(["default", "standard", "auto"]);
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readFastTierBytes(
  path: string,
): { kind: "missing" } | { kind: "error" } | { kind: "ok"; bytes: Buffer } {
  try {
    const bytes = opened(path, true);
    return bytes === undefined ? { kind: "missing" } : { kind: "ok", bytes };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing" } : { kind: "error" };
  }
}

function hasLocalCatalogQuirks(assetsPath: string | undefined): boolean {
  if (assetsPath === undefined) return false;
  const localPath = pyJoin(dirname(assetsPath), "catalog.local.yaml");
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
  if (tier === undefined || tier.trim() === "") return false;
  return !STANDARD_TIERS.has(tier.trim().toLowerCase());
}

// Invalid TOML has no fast tier; complex/ambiguous TOML defers to Python's tomllib.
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
  const read = readFastTierBytes(path);
  if (read.kind === "missing") return false;
  if (read.kind === "error" || hasLocalCatalogQuirks(assetsPath)) return true;
  if (backend === "claude") return claudeFastMode(read.bytes) !== false;
  try {
    return hasCodexFastTier(UTF8_FATAL.decode(read.bytes));
  } catch {
    return true;
  }
}
