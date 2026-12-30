import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import type { YamlMap } from "../../core/yaml.ts";
import { loadCatalog } from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { deferNow } from "../shared/result.ts";
import { admitAssetsMapping } from "./admit.ts";
import { detectHarness, scopedProviders } from "./followups-actions.ts";
import { checkFollowups, hasInvalidGroupValues } from "./probe-inert.ts";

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

function isNonStandardTier(tier: string | undefined): boolean {
  if (tier === undefined || tier.trim() === "") return false;
  return !STANDARD_TIERS.has(tier.trim().toLowerCase());
}

type TomlSection = "root" | "other" | { profile: string };
type TomlState = {
  section: TomlSection;
  selectedProfile: string | undefined;
  rootTier: string | undefined;
  readonly profileTiers: Map<string, string>;
};

function scanTomlCode(line: string): { code: string; balanced: boolean } {
  let quote: string | undefined;
  let depth = 0;
  let end = line.length;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (quote !== undefined) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") {
      end = i;
      break;
    } else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") {
      depth--;
      if (depth < 0) return { code: line.slice(0, end), balanced: false };
    }
  }
  return { code: line.slice(0, end).trim(), balanced: quote === undefined && depth === 0 };
}

function parseTomlStringValue(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return undefined;
  const quote = trimmed[0];
  if ((quote !== '"' && quote !== "'") || trimmed[trimmed.length - 1] !== quote) return undefined;
  const inner = trimmed.slice(1, -1);
  return inner.includes(quote) || inner.includes("\\") ? undefined : inner;
}

function isIdentChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    ch === "_" ||
    ch === "-"
  );
}

function isBareIdent(text: string): boolean {
  if (!text) return false;
  for (let i = 0; i < text.length; i++) {
    if (!isIdentChar(text[i] ?? "")) return false;
  }
  return true;
}

function parseTomlSection(code: string): TomlSection | undefined {
  if (!code.startsWith("[") || !code.endsWith("]")) return undefined;
  const inner = code.slice(1, -1).trim();
  if (!inner || inner.includes(",")) return undefined;
  if (inner.startsWith("profiles")) {
    const after = inner.slice("profiles".length).trimStart();
    if (!after.startsWith(".")) return after === "" ? "other" : undefined;
    const rawName = after.slice(1).trim();
    const quoted = parseTomlStringValue(rawName);
    const name = quoted ?? (isBareIdent(rawName) ? rawName : undefined);
    return name === undefined ? undefined : { profile: name };
  }
  return inner.includes("profiles") ? undefined : "other";
}

function applyTomlLine(state: TomlState, line: string): boolean {
  const { code, balanced } = scanTomlCode(line);
  if (!balanced) return false;
  if (!code) return true;
  if (code.startsWith("[")) {
    const section = parseTomlSection(code);
    if (section === undefined) return false;
    state.section = section;
    return true;
  }
  const eq = code.indexOf("=");
  if (eq <= 0) return false;
  const key = code.slice(0, eq).trim();
  if (!isBareIdent(key)) return false;
  const rhs = code.slice(eq + 1).trim();
  const isTarget = key === "service_tier" || (state.section === "root" && key === "profile");
  if (isTarget) {
    const value = parseTomlStringValue(rhs);
    if (value === undefined) return false;
    if (state.section === "root" && key === "profile") state.selectedProfile = value;
    else if (state.section === "root") state.rootTier = value;
    else if (typeof state.section === "object")
      state.profileTiers.set(state.section.profile, value);
    return true;
  }
  return !rhs.includes("service_tier") && !rhs.includes("profiles.");
}

function hasTomlUnicodeEscape(raw: string): boolean {
  for (let i = 0; i < raw.length - 1; i++) {
    if (raw[i] !== "\\") continue;
    let slashes = 1;
    while (i + slashes < raw.length && raw[i + slashes] === "\\") slashes++;
    const next = raw[i + slashes];
    if (slashes % 2 === 1 && (next === "u" || next === "U" || next === "x")) return true;
    i += slashes - 1;
  }
  return false;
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

function inspectCodexFastTier(raw: string): FastTierInspection {
  if (raw.includes('"""') || raw.includes("'''") || hasTomlUnicodeEscape(raw))
    return { kind: "defer" };
  const state: TomlState = {
    section: "root",
    selectedProfile: undefined,
    rootTier: undefined,
    profileTiers: new Map(),
  };
  for (const line of raw.split("\n")) {
    if (!applyTomlLine(state, line)) return { kind: "defer" };
  }
  const selected = state.selectedProfile;
  const profileTier = selected !== undefined ? state.profileTiers.get(selected) : undefined;
  const activeTier = profileTier ?? state.rootTier;
  if (activeTier === undefined || !isNonStandardTier(activeTier)) return { kind: "none" };
  if (profileTier !== undefined && selected !== undefined && selected.length > 50)
    return { kind: "defer" };
  const field =
    profileTier !== undefined && selected !== undefined
      ? `profiles.${selected}.service_tier`
      : "service_tier";
  return { kind: "fast", field, standard: "default", tier: activeTier };
}

function inspectClaudeFastTier(bytes: Buffer): FastTierInspection {
  if (hasBom(bytes)) return { kind: "defer" };
  try {
    const parsed: unknown = JSON.parse(UTF8_FATAL.decode(bytes));
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).fastMode === true
    )
      return { kind: "fast", field: "fastMode", standard: "false", tier: "fast" };
    return { kind: "none" };
  } catch {
    return { kind: "defer" };
  }
}

/** Inspect a Codex/Claude config file for a non-standard fast tier (matches `_fast_provider_defaults`). */
export function inspectFastTierDefault(
  path: string,
  backend: "codex" | "claude",
  assetsPath?: string,
): FastTierInspection {
  if (hasLocalCatalogQuirks(assetsPath)) return { kind: "defer" };
  const read = readFastTierBytes(path);
  if (read.kind === "missing") return { kind: "none" };
  if (read.kind === "error") return { kind: "defer" };
  if (backend === "claude") return inspectClaudeFastTier(read.bytes);
  try {
    return inspectCodexFastTier(UTF8_FATAL.decode(read.bytes));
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
