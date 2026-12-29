import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

import type { YamlMap } from "../../core/yaml.ts";
import { loadCatalog, parseTime } from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { admitAssetsMapping } from "./admit.ts";
import { detectHarness, scopedProviders } from "./followups-actions.ts";
import { AssetsContentionError, withAssetsLock } from "./lock.ts";
import { hasInvalidGroupValues } from "./probe-write.ts";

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
  const pending = assets.get("followups") ?? [];
  if (
    !Array.isArray(pending) ||
    pending.some(
      (f) =>
        harness === undefined ||
        !(f instanceof Map) ||
        parseTime(f.get("after"), { ms: 0, offsetMinutes: 0 }) === undefined,
    )
  )
    deferNow("probe follow-ups need Python");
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

export function lockMissingAccounts(path: string, result: CommandResult): CommandResult {
  try {
    return withAssetsLock(path, () => result);
  } catch (e) {
    if (e instanceof AssetsContentionError) return handled(1, [e.actionLine]);
    return handled(1, ["action: check assets lock access and rerun probe"]);
  }
}

const STANDARD_TIERS = new Set(["default", "standard", "auto"]);
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readFastTierText(path: string): string | undefined {
  try {
    return UTF8_FATAL.decode(readFileSync(path));
  } catch {
    return undefined;
  }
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

function stripTomlComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlStringValue(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return undefined;
  const quote = trimmed[0];
  if ((quote !== '"' && quote !== "'") || trimmed[trimmed.length - 1] !== quote) return undefined;
  const inner = trimmed.slice(1, -1);
  return inner.includes(quote) || inner.includes("\\") ? undefined : inner;
}

function isProfileChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    ch === "_" ||
    ch === "-"
  );
}

function parseTomlProfileHeader(code: string): string | undefined {
  if (!code.startsWith("[profiles.") || !code.endsWith("]")) return undefined;
  const body = code.slice("[profiles.".length, -1);
  if (body.startsWith('"') && body.endsWith('"')) return parseTomlStringValue(body);
  if (!body) return undefined;
  for (let i = 0; i < body.length; i++) {
    if (!isProfileChar(body[i] ?? "")) return undefined;
  }
  return body;
}

function applyTomlLine(state: TomlState, line: string): boolean {
  const code = stripTomlComment(line).trim();
  if (!code) return true;
  if (code.startsWith("[")) {
    const profile = parseTomlProfileHeader(code);
    state.section = profile === undefined ? "other" : { profile };
    return true;
  }
  const eq = code.indexOf("=");
  const key = eq < 0 ? "" : code.slice(0, eq).trim();
  const isTarget = key === "service_tier" || (state.section === "root" && key === "profile");
  if (isTarget) {
    const value = parseTomlStringValue(code.slice(eq + 1));
    if (value === undefined) return false;
    if (state.section === "root" && key === "profile") state.selectedProfile = value;
    else if (state.section === "root") state.rootTier = value;
    else if (typeof state.section === "object")
      state.profileTiers.set(state.section.profile, value);
    return true;
  }
  return !code.includes("service_tier") && !code.includes("profiles.");
}

// Fail closed (return true) on complex/ambiguous TOML so Python's tomllib handles it.
function hasCodexFastTier(raw: string): boolean {
  if (raw.includes('"""') || raw.includes("'''")) return true;
  const state: TomlState = {
    section: "root",
    selectedProfile: undefined,
    rootTier: undefined,
    profileTiers: new Map(),
  };
  for (const line of raw.split("\n")) {
    if (!applyTomlLine(state, line)) return true;
  }
  const activeTier =
    state.selectedProfile !== undefined && state.profileTiers.has(state.selectedProfile)
      ? state.profileTiers.get(state.selectedProfile)
      : state.rootTier;
  return isNonStandardTier(activeTier);
}

/** True when a Codex/Claude config file may set a non-standard fast tier (matches `_fast_provider_defaults`). */
export function hasFastTierDefault(path: string, backend: "codex" | "claude"): boolean {
  const raw = readFastTierText(path);
  if (raw === undefined) return false;
  if (backend === "codex") return hasCodexFastTier(raw);
  try {
    const parsed: unknown = JSON.parse(raw);
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).fastMode === true
    );
  } catch {
    return false;
  }
}
