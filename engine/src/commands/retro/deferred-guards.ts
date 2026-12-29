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
  type YamlMap,
  type YamlValue,
} from "../../core/yaml.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { selectedPolicy } from "../review/round-policy.ts";
import { checkoutRoot } from "../selection/io.ts";
import { isAbsent, realPathOf } from "../shared/sandbox.ts";
import { hasSteeringEnv } from "../shared/steering-env.ts";

export { hasSteeringEnv };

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

function checkPreferences(
  child: YamlValue,
  repos: ReadonlySet<string>,
  allowPreferencesRetro: boolean,
): void {
  if (!(child instanceof Map)) deferNow("assets preferences is not a mapping");
  if (child.has("ledger") && !(child.get("ledger") instanceof Map))
    deferNow("assets preferences.ledger is not a mapping");
  if (!allowPreferencesRetro) {
    rejectBlockedAssetKeys(child, repos, false);
    return;
  }
  for (const [prefKey, prefValue] of Array.from(child)) {
    if (prefKey === "retro") continue;
    rejectBlockedKey(prefKey);
    rejectBlockedAssetKeys(prefValue, repos, false);
  }
}

function rejectBlockedAssetKeys(
  value: YamlValue,
  repos: ReadonlySet<string>,
  allowPreferencesRetro = false,
): void {
  if (typeof value === "string") {
    if (value.length > 0 && FLOW_OR_QUOTE_START.has(value[0] ?? ""))
      deferNow("assets YAML has unclosed quote or flow token");
    return;
  }
  if (value instanceof Map) {
    for (const [key, child] of Array.from(value)) {
      rejectBlockedKey(key);
      if (key === "preferences") {
        checkPreferences(child, repos, allowPreferencesRetro);
        continue;
      }
      if (key === "repo_aliases") {
        if (!(child instanceof Map)) deferNow("assets repo_aliases is not a mapping");
        for (const [aliasKey, aliasValue] of Array.from(child)) {
          if (
            strip(aliasKey) !== aliasKey ||
            repos.has(casefold(aliasKey)) ||
            aliasKey.includes("/") ||
            aliasKey.includes("\\")
          )
            deferNow("assets may alias this repo");
          rejectBlockedKey(aliasKey);
          rejectBlockedAssetKeys(aliasValue, repos, false);
        }
        continue;
      }
      rejectBlockedAssetKeys(child, repos, false);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) rejectBlockedAssetKeys(item, repos, false);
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
  repo: string | readonly string[],
  allowPreferencesRetro = false,
): YamlMap | undefined {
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
  const repos = typeof repo === "string" ? [repo] : repo;
  rejectBlockedAssetKeys(parsed, new Set(repos.map(casefold)), allowPreferencesRetro);
  return parsed;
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
