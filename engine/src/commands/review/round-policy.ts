// #617 P4a: the checkout policy a review round reads, as `_selected_repo_policy(check_fs=False)`
// loads it: `_project_options`'s typed `Review-options` (`_typed_process_field` with
// `project_options`) and the hold `report_compatibility(root, gate=True)` returns. A policy Python
// could read otherwise defers: an unknown key of a JSON field, whose warning names the install's update
// command; an outdated install; an unreadable or non-UTF-8 file.
import { realpathSync } from "node:fs";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pyRepr } from "../../core/policy-text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { DupKeyError, JsonDecodeError, PyValueError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads, type PyJson } from "../landing/forge/py-json.ts";
import { skillVersion } from "../ops/usage-store.ts";
import { checkoutRoot, readPolicy } from "../selection/io.ts";
import { Defer } from "./report-text.ts";
import { REVIEW_OPTION_CHECKS } from "./round-options.ts";

/** The keys of orch_policy_schema's `_PROCESS_MAPS`, and the nested options `project_options` keeps. */
export const PROCESS_MAPS: Readonly<Record<string, string>> = {
  Context: "refresh_tokens refresh_percent",
  Usage: "flag_unapproved_fast",
  Ledger:
    "daily_min_ratio daily_min_baseline_rows daily_timezone friction_default_category " +
    "friction_default_severity usage_enabled usage_source_bytes usage_max_rows",
  Tick:
    "interval_minutes jitter_seconds stall_minutes stall_minutes_by_work_type max_quiet_ticks " +
    "pr_hold_hours signal_timeout_seconds signals",
  Worktrees: "retire min_idle_hours advise_over",
  Board:
    "language stale_hours owner_question_reminder_hours state_prefixes default_repo reconcile " +
    "forge_cache_ttl_seconds forge_batch_size forge_timeout_seconds issue_growth_days " +
    "nudge_timezone close_after_days thread_id_max_chars",
  Supervision: "report_progress child_health",
  Release: "notify",
  Surface:
    "delegate_high_risk orchestrator_min_phases orchestrator_min_children orchestrator_min_hours " +
    "orchestrator_on_stacked orchestrator_on_other_repo orchestrator_on_owner_steers",
  "Review-options": Object.keys(REVIEW_OPTION_CHECKS).join(" "),
  Refusal: "retries reword_first max_families",
  Priority: "enabled default_reach skill_reach thresholds",
  Retro:
    "advise_on_land advise_on_item_done gate_manual_clear_ratio gate_min_resolved " +
    "max_groups_per_day min_gap_hours bypass_severity reservation_hours hold_dedupe_minutes " +
    "cap_exempt_severity",
};
export const NESTED: Readonly<Record<string, string>> = {
  "Board.state_prefixes": "needs-owner in-progress pending done blocked",
  "Priority.thresholds": "P0 P1 P2",
  "Supervision.child_health": "window_hours cap_closures repeat_friction escalations",
};
const words = (text: string | undefined): readonly string[] => text?.split(" ") ?? [];

type Decoded = ReadonlyMap<string, PyJson>;

/** `json.loads(raw)` as `_typed_process_field` reads it: the object, else undefined. */
function decoded(key: string, raw: string): Decoded | undefined {
  try {
    const value = pyJsonLoads(raw, key === "Retro");
    return isDict(value) ? value : undefined;
  } catch (error) {
    if (error instanceof JsonDecodeError || error instanceof DupKeyError) return undefined;
    throw error;
  }
}

/** `project_options` for one option: its value without the keys it drops, and whether it dropped one. */
function projected(
  field: string,
  option: string,
  value: PyJson,
  paths?: string[][],
): [PyJson, boolean] {
  if (!isDict(value)) return [value, false];
  const keep = (inner: Decoded, known: readonly string[], harness?: string): [Decoded, boolean] => {
    const kept = new Map(
      [...inner].filter(([key]) => {
        if (known.includes(key)) return true;
        paths?.push(harness === undefined ? [field, option, key] : [field, option, harness, key]);
        return false;
      }),
    );
    return [kept, kept.size < inner.size];
  };
  const nested = NESTED[`${field}.${option}`];
  if (nested !== undefined) return keep(value, words(nested));
  if (field !== "Review-options" || option !== "by_harness") return [value, false];
  const result = new Map<string, PyJson>();
  let dropped = false;
  for (const [name, options] of Array.from(value)) {
    if (!isDict(options)) {
      result.set(name, options);
      continue;
    }
    const [kept, lost] = keep(options, ["cross_family_high_risk"], name);
    dropped ||= lost;
    if (kept.size > 0 || options.size === 0) result.set(name, kept);
  }
  return [result, dropped];
}

// Python orders tuples by component, then strings by Unicode code point.
function comparePaths(a: string[], b: string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const left = a[i] ?? "",
      right = b[i] ?? "";
    if (left === right) continue;
    for (let j = 0; j < Math.min(left.length, right.length); j++) {
      const diff = (left.codePointAt(j) ?? 0) - (right.codePointAt(j) ?? 0);
      if (diff !== 0) return diff;
    }
    return left.length - right.length;
  }
  return a.length - b.length;
}

/** `_typed_process_field(key, raw)` on a `_PROCESS_MAPS` field: the kept options and whether any key
 *  was unknown, or undefined when it is not an object. */
export function typed(
  key: string,
  raw: string,
  paths?: string[][],
): [Map<string, PyJson>, boolean] | undefined {
  const value = decoded(key, raw);
  if (value === undefined) return undefined;
  const known = words(PROCESS_MAPS[key]);
  const dropped = [...value.keys()].filter((name) => !known.includes(name));
  for (const name of dropped) paths?.push([key, name]);
  let unknown = dropped.length > 0;
  const kept = new Map<string, PyJson>();
  for (const [name, item] of Array.from(value)) {
    if (!known.includes(name)) continue;
    const [option, lost] = projected(key, name, item, paths);
    unknown ||= lost;
    kept.set(name, option);
  }
  paths?.sort(comparePaths);
  return [kept, unknown];
}

/** The decoded value as plain JSON: every option the checks accept is one. */
const plain = (value: PyJson): unknown =>
  isDict(value)
    ? Object.fromEntries([...value].map(([key, item]) => [key, plain(item)]))
    : Array.isArray(value)
      ? value.map(plain)
      : value;

/** `parsed["Review-options"]`: the typed value, or null when Python rejects it. */
export function reviewOptionsField(
  raw: string,
  paths?: string[][],
): Readonly<Record<string, unknown>> | null {
  const found = typed("Review-options", raw, paths);
  if (found === undefined) return null;
  const [options] = found;
  const valid = [...options].every(([name, value]) => REVIEW_OPTION_CHECKS[name]?.(value) === true);
  return valid ? (plain(options) as Record<string, unknown>) : null;
}

/** `run()`, or a Defer for `reason` when it throws. */
function orDefer<T>(run: () => T, reason: string): T {
  try {
    return run();
  } catch {
    throw new Defer(reason);
  }
}
const realpath = (path: string): string =>
  orDefer(() => realpathSync(path), "realpath of a missing directory");

type Policy = ReturnType<typeof readPolicy>;

/** `_selected_repo_policy(repo_dir, check_fs=False)`: the policy's directory and the policy. */
export function selectedPolicy(
  dir: string,
  allowUnreadable = false,
  env?: NodeJS.ProcessEnv,
): readonly [string, Policy] {
  const load = (at: string): Policy => {
    const policy = readPolicy(at, () => [], true);
    if (!allowUnreadable && policy.errors.some((error) => error.startsWith("cannot read ")))
      throw new Defer("an unreadable policy");
    return policy;
  };
  const policy = load(dir);
  if (policy.found) return [dir, policy];
  const root = checkoutRoot(dir, env);
  return realpath(root) === realpath(dir) ? [dir, policy] : [root, load(root)];
}

/** `os.path.join(directory, name)`. */
const joined = (directory: string, name: string): string =>
  directory === "" || directory.endsWith("/") ? directory + name : `${directory}/${name}`;

/** `core._project_options(root, strict_review=strict)`, but only its `Review-options` entry. */
export function projectOptions(root: string, strict: boolean): Readonly<Record<string, unknown>> {
  const [selected, policy] = selectedPolicy(root);
  const raw = policy.fields.get("Review-options");
  const value = raw === undefined ? null : reviewOptionsField(raw);
  if (
    strict &&
    (policy.invalidFields.has("Review-options") || (raw !== undefined && value === null))
  ) {
    const shown = raw === undefined || raw === "" ? "(invalid or duplicate field)" : raw;
    const source = joined(selected, policy.source ?? "AGENTS.md");
    throw new PyValueError(
      `repair Review-options value ${pyRepr(shown)} in ${source}; ` +
        `then run orch.py policy --check --repo-dir ${shellQuote(selected)}`,
    );
  }
  return value === null ? {} : { "Review-options": value };
}

const VERSION = pythonRegex(String.raw`\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\Z`);
/** `installed_version`: components compared by digit count, then as text. */
export const version = (text: string): readonly string[] | undefined =>
  VERSION.exec(text)
    ?.slice(1)
    .map((part) => `${String(part.length).padStart(4, "0")}:${part}`);
export const older = (left: readonly string[], right: readonly string[]): boolean =>
  left.join(" ") < right.join(" ");

export function repairMinimum(policy: Policy): string {
  const source = policy.source ?? "AGENTS.md";
  const edit = policy.fields.has("Skill-version")
    ? "replace the Skill-version declaration with one"
    : "keep one";
  return `edit ${source}: ${edit} '- Skill-version: >=X.Y.Z' line using the required release numbers`;
}

/** `report_compatibility(root, gate=True)`: the hold, else undefined; it prints no warning here. */
export function compatibility(root: string, env?: NodeJS.ProcessEnv): string | undefined {
  return policyCompatibility(selectedPolicy(root, false, env)[1]);
}

export function policyCompatibility(policy: Policy): string | undefined {
  if (!policy.found) return undefined;
  for (const [key, raw] of Array.from(policy.fields))
    if (Object.hasOwn(PROCESS_MAPS, key) && typed(key, raw)?.[1] === true)
      throw new Defer("an unknown policy key warns with the install's update command");
  const declared = policy.fields.get("Skill-version");
  const minimum = declared?.startsWith(">=") === true ? version(declared.slice(2)) : undefined;
  if (
    policy.invalidFields.has("Skill-version") ||
    (declared !== undefined && minimum === undefined)
  ) {
    return repairMinimum(policy);
  }
  if (minimum === undefined) return undefined;
  const installed = version(orDefer(skillVersion, "the installed version needs Python"));
  if (installed === undefined || older(installed, minimum))
    throw new Defer("an outdated install holds with the update command");
  return undefined;
}
