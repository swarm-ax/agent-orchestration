/**
 * The effective worktree policy: defaults, then `preferences.worktrees` of `assets.yaml`, then the
 * repository's `- Worktrees:` line. A user's `retire: off` is final: no repository can undo it.
 * Matches `options` in skills/agent-orchestration/scripts/orch_worktrees.py.
 */
import { readFileSync } from "node:fs";

import { loadAssets, preference } from "../../core/assets.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { overrideWarning } from "../../slice-router/resolve.ts";
import { readPolicy } from "../selection/io.ts";

export type WorktreePolicy = {
  retire: "advise" | "auto" | "off";
  minIdleHours: number;
  adviseOver: number;
  /** Who turned retirement off; absent unless `retire` is `off`. */
  offBy?: "preferences.worktrees.retire" | "the Worktrees.retire override";
};
export type PolicyResult = { ok: true; policy: WorktreePolicy } | { ok: false; action: string };

const ACTION =
  "action: fix preferences.worktrees using orch.py check or Worktrees using orch.py policy --check, then rerun";
const KEYS = ["retire", "min_idle_hours", "advise_over"];

function valid(key: string, value: unknown): boolean {
  if (key === "retire") return value === "advise" || value === "auto" || value === "off";
  if (!KEYS.includes(key) || typeof value !== "number") return false;
  return Number.isInteger(value) && value >= 0 && value <= 2147483647;
}

/** The `- Worktrees:` JSON object; `undefined` when it is not a valid one. */
function override(raw: string): Map<string, unknown> | undefined {
  let found: unknown;
  try {
    found = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof found !== "object" || found === null || Array.isArray(found)) return undefined;
  const entries = new Map<string, unknown>(Object.entries(found));
  return Array.from(entries).every(([key, value]) => valid(key, value)) ? entries : undefined;
}

function userSettings(assets: YamlMap): Map<string, YamlValue> | undefined {
  const found = preference(assets, "worktrees");
  if (found === null || found === undefined) return new Map();
  if (!(found instanceof Map)) return undefined;
  return Array.from(found).every(([key, value]) => valid(key, value)) ? found : undefined;
}

/** The warning for an override of this command, which has no runtime to choose any more. */
export function staleOverride(assetsFile: string): string | undefined {
  const load = loadAssets(assetsFile, (path) => {
    try {
      return readFileSync(path);
    } catch {
      return undefined;
    }
  });
  if (!load.ok) return undefined;
  const found = preference(load.assets, "runtime.slice_overrides");
  if (!(found instanceof Map) || !found.has("worktrees")) return undefined;
  return `warning: ${overrideWarning("worktrees")}`;
}

/** Merges the parsed assets and the repository's raw `Worktrees` value. */
export function worktreePolicy(assets: YamlMap, repoValue: string | undefined): PolicyResult {
  const user = userSettings(assets);
  const repo = repoValue === undefined ? new Map<string, unknown>() : override(repoValue);
  if (user === undefined || repo === undefined) return { ok: false, action: ACTION };
  const pick = (key: string, fallback: unknown) => repo.get(key) ?? user.get(key) ?? fallback;
  const userOff = user.get("retire") === "off";
  const retire = userOff ? "off" : (pick("retire", "advise") as WorktreePolicy["retire"]);
  const policy: WorktreePolicy = {
    retire,
    minIdleHours: Number(pick("min_idle_hours", 24)),
    adviseOver: Number(pick("advise_over", 20)),
  };
  if (retire === "off")
    policy.offBy = userOff ? "preferences.worktrees.retire" : "the Worktrees.retire override";
  return { ok: true, policy };
}

/** Reads `assetsFile` and the policy of the repository rooted at `repoRoot`. */
export function readWorktreePolicy(assetsFile: string, repoRoot: string): PolicyResult {
  try {
    const load = loadAssets(assetsFile, (path) => {
      try {
        return readFileSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    });
    const repo = readPolicy(repoRoot, () => [], true);
    const unreadable = repo.errors.some((error) => error.startsWith("cannot read "));
    if (!load.ok || unreadable || repo.invalidFields.has("Worktrees"))
      return { ok: false, action: ACTION };
    return worktreePolicy(load.assets, repo.fields.get("Worktrees"));
  } catch {
    return { ok: false, action: ACTION };
  }
}
