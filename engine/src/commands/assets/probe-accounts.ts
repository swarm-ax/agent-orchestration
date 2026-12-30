import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import type { YamlMap } from "../../core/yaml.ts";
import { loadCatalog } from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { deferNow } from "../shared/result.ts";
import { admitAssetsMapping } from "./admit.ts";
import { detectHarness, scopedProviders } from "./followups-actions.ts";
import { checkFollowups, hasInvalidGroupValues } from "./probe-inert.ts";
import { casefold, inspectCodexToml } from "./probe-toml.ts";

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
function missingAccount(pool: YamlMap, env: Env, home?: string): string | undefined {
  const id = pool.get("id");
  if (typeof id !== "string" || pool.has("probe") || pool.get("status") === "exhausted")
    deferNow("provider sampling needs Python");
  checkGroups(pool);
  const kind = id.toLowerCase();
  if (kind === "antigravity") deferNow("provider sampling needs Python");
  if (kind !== "codex" && kind !== "claude") return undefined;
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
  const why =
    kind === "claude" ? `no OAuth credentials in ${dir}` : `no sessions dir at ${dir}/sessions`;
  return `${id}: unverified (${why})`;
}

export function capabilityAssets(
  text: string,
  path: string,
  env: Env,
  home?: string,
): { assets: YamlMap; notices: string[] } {
  const harness = detectHarness(env);
  const assets = admitAssetsMapping(text, (a) => scopedProviders(a, harness));
  checkFollowups(assets, harness, false, true);
  loadCatalog(skillFile("catalog.yaml"), path);
  const notices: string[] = [];
  const providers = assets.get("providers");
  if (Array.isArray(providers))
    for (const pool of providers) {
      if (!(pool instanceof Map)) deferNow("provider layout needs Python");
      const line = missingAccount(pool, env, home);
      if (line !== undefined) notices.push(line);
    }
  return { assets, notices };
}

const STANDARD_TIERS = new Set(["default", "standard", "auto"]);
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readFastTierBytes(
  path: string,
): { kind: "missing" } | { kind: "error" } | { kind: "ok"; bytes: Buffer } {
  try {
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

function isNonStandardTier(
  tier: string | undefined,
  standardTiers: ReadonlySet<string> = STANDARD_TIERS,
): boolean {
  if (tier === undefined || tier.trim() === "") return false;
  return !standardTiers.has(casefold(tier.trim()));
}

export type FastTierInspection =
  | { readonly kind: "none" }
  | { readonly kind: "defer" }
  | {
      readonly kind: "fast";
      readonly field: string;
      readonly standard: "default" | "false";
      readonly tier: string;
    };

function inspectClaudeFastTier(
  bytes: Buffer,
  standardTiers: ReadonlySet<string>,
): FastTierInspection {
  if (hasBom(bytes)) return { kind: "defer" };
  try {
    const parsed: unknown = JSON.parse(UTF8_FATAL.decode(bytes));
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).fastMode === true &&
      isNonStandardTier("fast", standardTiers)
    )
      return { kind: "fast", field: "fastMode", standard: "false", tier: "fast" };
    return { kind: "none" };
  } catch {
    return { kind: "defer" };
  }
}

export type InspectFastTierOptions = {
  readonly standardTiers?: ReadonlySet<string>;
  readonly skipLocalQuirksCheck?: boolean;
};

/** Inspect a Codex/Claude config file for a non-standard fast tier (matches `_fast_provider_defaults`). */
export function inspectFastTierDefault(
  path: string,
  backend: "codex" | "claude",
  assetsPath?: string,
  options?: InspectFastTierOptions,
): FastTierInspection {
  if (options?.skipLocalQuirksCheck !== true && hasLocalCatalogQuirks(assetsPath))
    return { kind: "defer" };
  const read = readFastTierBytes(path);
  if (read.kind === "missing") return { kind: "none" };
  if (read.kind === "error") return { kind: "defer" };
  const standardTiers = options?.standardTiers ?? STANDARD_TIERS;
  if (backend === "claude") return inspectClaudeFastTier(read.bytes, standardTiers);
  try {
    const parsed = inspectCodexToml(UTF8_FATAL.decode(read.bytes));
    if (parsed.kind !== "value") return parsed;
    if (!isNonStandardTier(parsed.tier, standardTiers)) return { kind: "none" };
    return { kind: "fast", field: parsed.field, standard: "default", tier: parsed.tier };
  } catch {
    return { kind: "defer" };
  }
}

/** True when a Codex/Claude config file may set a non-standard fast tier (matches `_fast_provider_defaults`). */
export function hasFastTierDefault(
  path: string,
  backend: "codex" | "claude",
  assetsPath?: string,
): boolean {
  return inspectFastTierDefault(path, backend, assetsPath).kind !== "none";
}
