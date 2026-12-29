// Caller-relative I/O and harness projection for live probe.
import { accessSync, constants, lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import { strip, type YamlMap } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseTime } from "../../reviewer-selection/quota.ts";
import { deferNow } from "../shared/result.ts";
import { admitAssetsMapping } from "./admit.ts";
import { detectHarness, scopedProviders } from "./followups-actions.ts";
import { assetsLockPath } from "./lock.ts";
import type { ProbeSamplers } from "./probe-live-args.ts";
import type { AssetsFileOps } from "./transaction.ts";

export { detectHarness };
export { shellQuote } from "../../commands-dispatch/pycompat.ts";

export function callerPath(cwd: string, path: string): string {
  if (!isAbsolute(cwd) || path.split("/").includes("..")) deferNow("live probe cwd");
  return isAbsolute(path) ? path : join(cwd, path);
}

export function admitProbe(text: string, harness: string | undefined): YamlMap {
  return admitAssetsMapping(text, (a) => scopedProviders(a, harness));
}

// Python stamps undated entries and prints due follow-ups outside a harness.
export function checkFollowups(a: YamlMap, harness: string | undefined, discovered = false): void {
  const items = a.get("followups") ?? [];
  if (!Array.isArray(items)) deferNow("probe follow-ups need Python");
  for (const item of items) {
    if ((!discovered && harness === undefined) || !(item instanceof Map))
      deferNow("probe follow-ups need Python");
    const dated = ["recorded_at", "after", "seen_at"].some((key) => {
      const raw = item.get(key);
      return (
        typeof raw === "string" &&
        raw === strip(raw) &&
        parseTime(raw, { ms: 0, offsetMinutes: 0 }) !== undefined
      );
    });
    if (!dated) deferNow("probe follow-ups need Python");
  }
}

// The router supplies only the local Codex sampler. A missing account directory
// proves the Claude result without opening a credential or running a live sampler.
export function localSamplers(
  supplied: ProbeSamplers,
  cwd: string,
  claudeDir: string,
  ops: AssetsFileOps,
): ProbeSamplers {
  if (supplied.claude !== undefined) return supplied;
  return {
    ...supplied,
    claude: () => {
      if (ops.lstat(callerPath(cwd, claudeDir)) !== undefined)
        deferNow("configured provider needs Python");
      return { ok: false, error: `unverified (no OAuth credentials in ${claudeDir})` };
    },
  };
}

// Python reports filesystem exceptions itself. Check access without opening a
// permanent SQLite file or creating an assets directory during admission.
export function checkProbeAccess(real: string): void {
  let dir = dirname(real);
  while (lstatSync(dir, { throwIfNoEntry: false }) === undefined) {
    const parent = dirname(dir);
    if (parent === dir) deferNow("assets");
    dir = parent;
  }
  accessSync(dir, constants.W_OK | constants.X_OK);
  const lock = assetsLockPath(real);
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const info = lstatSync(lock + suffix, { throwIfNoEntry: false });
    if (info === undefined) continue;
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (info.mode & 0o677) !== 0o600 ||
      info.uid !== process.getuid?.()
    )
      deferNow("assets lock needs Python");
  }
}

const STANDARD_TIERS = new Set(["default", "standard", "auto"]);
const TOML_PROFILE = pythonRegex(
  String.raw`^\s*\[profiles\.(?:"([^"\\]+)"|([\w-]+))\]\s*(?:#.*)?\Z`,
);
const TOML_SECTION = pythonRegex(String.raw`^\s*\[`);
const TOML_STR_ASSIGN = pythonRegex(
  String.raw`^\s*(profile|service_tier)\s*=\s*(["'])([^"\\]*)\2\s*(?:#.*)?\Z`,
);
const TOML_TIER_OR_PROFILE = pythonRegex(String.raw`\b(?:service_tier|profiles\.)`);
const TOML_ROOT_PROFILE = pythonRegex(String.raw`^profile\s*=`);
const TOML_EOL = pythonRegex(String.raw`\r?\n`);
const TOML_MULTILINE = pythonRegex(String.raw`"""|'''`);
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

function applyTomlLine(state: TomlState, line: string): boolean {
  if (TOML_SECTION.test(line)) {
    const m = TOML_PROFILE.exec(line);
    state.section = m ? { profile: m[1] ?? m[2] ?? "" } : "other";
    return true;
  }
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return true;
  const assign = TOML_STR_ASSIGN.exec(line);
  if (assign) {
    const [, key, , value = ""] = assign;
    if (state.section === "root" && key === "profile") state.selectedProfile = value;
    else if (state.section === "root" && key === "service_tier") state.rootTier = value;
    else if (typeof state.section === "object" && key === "service_tier")
      state.profileTiers.set(state.section.profile, value);
    return true;
  }
  const commentAt = trimmed.indexOf("#");
  const code = commentAt < 0 ? trimmed : trimmed.slice(0, commentAt);
  return !(
    TOML_TIER_OR_PROFILE.test(code) ||
    (state.section === "root" && TOML_ROOT_PROFILE.test(code))
  );
}

// Fail closed (return true) on complex/ambiguous TOML so Python's tomllib handles it.
function hasCodexFastTier(raw: string): boolean {
  if (TOML_MULTILINE.test(raw)) return true;
  const state: TomlState = {
    section: "root",
    selectedProfile: undefined,
    rootTier: undefined,
    profileTiers: new Map(),
  };
  for (const line of raw.split(TOML_EOL)) {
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
