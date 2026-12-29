import { lstatSync, readFileSync, statSync } from "node:fs";

import { validSignature } from "../../backlog/distinct.ts";
import { deferNow } from "../../commands-retro/types.ts";

export { validSignature };
import {
  parseYaml,
  splitLines,
  strip,
  stripComment,
  unquoted,
  type YamlValue,
} from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { selectedPolicy } from "../review/round-policy.ts";
import { checkoutRoot } from "../selection/io.ts";
import { isAbsent, realPathOf } from "../shared/sandbox.ts";

const STEERING = pythonRegex(
  String.raw`^(?:ORCH_|GIT_(?!EDITOR\Z)|AGENT_ORCHESTRATION_(?!ASSETS\Z))`,
);
// Exact AO_* variables read by Python that affect command behavior (excludes launcher/runtime
// variables such as AO_ENGINE, AO_NATIVE, AO_PYTHON_CLI, AO_BIN_PATH, AO_BIN_CACHE_DIR,
// AO_ENGINE_RECORD, AO_OFFLINE, and AO_PRIVATE_TERMS which is ported in ./private-terms.ts and
// only consulted by Python during upstream issue creation after GitHub calls).
const AO_STEERING = new Set([
  "AO_FORGE_OBSERVER_CACHE",
  "AO_HOST_ID",
  "AO_IDEMPOTENCY_RETENTION_DAYS",
  "AO_INTERNAL_STREAM",
  "AO_LEDGER_CACHE",
  "AO_LEDGER_INDEX",
  "AO_NO_DAEMON",
  "AO_PLAN_LOCK_FD",
  "AO_WAIT_CHECKS_BASE_SECONDS",
  "AO_WAIT_CHECKS_BUDGET_SECONDS",
  "AO_WAIT_CHECKS_MAX_SECONDS",
]);

/** True when `env` sets a variable that steers Python's retro-check behavior. */
export function hasSteeringEnv(env?: Readonly<Record<string, string | undefined>>): boolean {
  return Object.keys(env ?? {}).some((key) => AO_STEERING.has(key) || STEERING.test(key));
}

const BLOCKED_ASSET_KEYS = new Set(["retro", "retros", "evidence", "evidence_sink", "repos"]);
const FLOW_OR_QUOTE_START = new Set(['"', "'", "[", "{", "]", "}"]);
const POLICY_KEYS = [
  "Retro",
  "Retro lanes",
  "Retro land",
  "Priority",
  "Skill-version",
  "Review-options",
] as const;

function rejectBlockedKey(key: string): void {
  if (key.length > 0 && FLOW_OR_QUOTE_START.has(key[0] ?? ""))
    deferNow("assets YAML has unclosed quote or flow token");
  if (BLOCKED_ASSET_KEYS.has(key) || key.startsWith("retro.") || key.startsWith("evidence."))
    deferNow("assets configures retro, evidence, or repos");
}

function checkPreferences(child: YamlValue, repo: string, allowPreferencesRetro: boolean): void {
  if (!(child instanceof Map)) deferNow("assets preferences is not a mapping");
  if (child.has("ledger") && !(child.get("ledger") instanceof Map))
    deferNow("assets preferences.ledger is not a mapping");
  if (!allowPreferencesRetro) {
    rejectBlockedAssetKeys(child, repo, false);
    return;
  }
  for (const [prefKey, prefValue] of Array.from(child)) {
    if (prefKey === "retro") continue;
    rejectBlockedKey(prefKey);
    rejectBlockedAssetKeys(prefValue, repo, false);
  }
}

function rejectBlockedAssetKeys(
  value: YamlValue,
  repo: string,
  allowPreferencesRetro = false,
): void {
  const lowerRepo = repo.toLowerCase();
  if (typeof value === "string") {
    if (value.length > 0 && FLOW_OR_QUOTE_START.has(value[0] ?? ""))
      deferNow("assets YAML has unclosed quote or flow token");
    return;
  }
  if (value instanceof Map) {
    for (const [key, child] of Array.from(value)) {
      rejectBlockedKey(key);
      if (key === "preferences") {
        checkPreferences(child, repo, allowPreferencesRetro);
        continue;
      }
      if (key === "repo_aliases") {
        if (!(child instanceof Map)) deferNow("assets repo_aliases is not a mapping");
        for (const [aliasKey, aliasValue] of Array.from(child)) {
          if (
            strip(aliasKey) !== aliasKey ||
            strip(aliasKey).toLowerCase() === lowerRepo ||
            aliasKey.includes("/") ||
            aliasKey.includes("\\")
          )
            deferNow("assets may alias this repo");
          rejectBlockedKey(aliasKey);
          rejectBlockedAssetKeys(aliasValue, repo, false);
        }
        continue;
      }
      rejectBlockedAssetKeys(child, repo, false);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) rejectBlockedAssetKeys(item, repo, false);
  }
}

function decodeAssetsUtf8(assetsPath: string): string {
  const bytes = readFileSync(assetsPath);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    deferNow("assets YAML is not valid UTF-8");
  }
}

function hasStrayFlowBracket(text: string): boolean {
  let depth = 0;
  for (const raw of splitLines(text.startsWith("\ufeff") ? text.slice(1) : text)) {
    const line = strip(stripComment(raw));
    if (line === "" || line.startsWith("#") || line.startsWith("%YAML ")) continue;
    for (const i of unquoted(line)) {
      const ch = line[i];
      if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") {
        depth--;
        if (depth < 0) return true;
      }
    }
  }
  return depth !== 0;
}

/** True when `path` exists and resolves to a readable directory. */
export function isReadableDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Reject assets files that configure retro, evidence sinks, or alias/define repos. */
export function requirePlainAssets(
  assetsPath: string,
  repo: string,
  allowPreferencesRetro = false,
): void {
  if (isAbsent(assetsPath)) return;
  if (!lstatSync(assetsPath).isFile()) deferNow("assets is not a regular file");
  const text = decodeAssetsUtf8(assetsPath);
  if (hasStrayFlowBracket(text)) deferNow("assets YAML has unbalanced flow brackets");
  let parsed: YamlValue;
  try {
    parsed = parseYaml(text, {
      discarded: () => deferNow("assets YAML has duplicate or trailing entries"),
    });
  } catch (err) {
    if (err instanceof Error && err.message === "assets YAML has duplicate or trailing entries")
      throw err;
    deferNow("assets YAML cannot be parsed");
  }
  if (!(parsed instanceof Map)) deferNow("assets YAML is not a mapping");
  rejectBlockedAssetKeys(parsed, repo, allowPreferencesRetro);
}

function checkPolicyFields(policy: ReturnType<typeof selectedPolicy>[1]): void {
  if (!policy.found) return;
  if (policy.errors.length > 0) deferNow("repo policy has errors");
  for (const key of POLICY_KEYS)
    if (policy.fields.has(key) || policy.invalidFields.has(key))
      deferNow("repo policy sets retro, review-options, or compatibility fields");
}

export function requirePlainPolicy(
  root: string,
  env?: Readonly<Record<string, string | undefined>>,
): void {
  let local: ReturnType<typeof selectedPolicy>[1];
  try {
    const [selectedDir, policy] = selectedPolicy(root, true, env);
    local = policy;
    const top = checkoutRoot(root, env);
    if (realPathOf(top) !== realPathOf(selectedDir) && local.found)
      deferNow("subdir policy differs from checkout root");
  } catch (err) {
    if (err instanceof Error && err.message === "subdir policy differs from checkout root")
      throw err;
    deferNow("repo policy check needs Python");
  }
  checkPolicyFields(local);
}
