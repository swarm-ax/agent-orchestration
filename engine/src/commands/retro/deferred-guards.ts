import { lstatSync, readFileSync } from "node:fs";

import { deferNow } from "../../commands-retro/types.ts";
import { parseYaml, type YamlValue } from "../../core/yaml.ts";
import { selectedPolicy } from "../review/round-policy.ts";
import { checkoutRoot } from "../selection/io.ts";
import { isAbsent, realPathOf } from "../shared/sandbox.ts";

const BLOCKED_ASSET_KEYS = new Set(["retro", "evidence", "evidence_sink", "repos"]);
const POLICY_KEYS = [
  "Retro",
  "Retro lanes",
  "Retro land",
  "Priority",
  "Skill-version",
  "Review-options",
] as const;

function rejectBlockedAssetKeys(value: YamlValue, repo: string): void {
  const lowerRepo = repo.toLowerCase();
  if (value instanceof Map) {
    for (const [key, child] of Array.from(value)) {
      if (BLOCKED_ASSET_KEYS.has(key) || key.startsWith("retro.") || key.startsWith("evidence."))
        deferNow("assets configures retro, evidence, or repos");
      if (key === "repo_aliases") {
        if (!(child instanceof Map)) deferNow("assets repo_aliases is not a mapping");
        for (const aliasKey of child.keys()) {
          if (aliasKey.toLowerCase() === lowerRepo || aliasKey.includes("/"))
            deferNow("assets may alias this repo");
        }
        continue;
      }
      rejectBlockedAssetKeys(child, repo);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) rejectBlockedAssetKeys(item, repo);
  }
}

/** Reject assets files that configure retro, evidence sinks, or alias/define repos. */
export function requirePlainAssets(assetsPath: string, repo: string): void {
  if (isAbsent(assetsPath)) return;
  if (!lstatSync(assetsPath).isFile()) deferNow("assets is not a regular file");
  const text = readFileSync(assetsPath, "utf8");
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
  rejectBlockedAssetKeys(parsed, repo);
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
