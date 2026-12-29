import { isDeepStrictEqual } from "node:util";

import { preference } from "../../core/assets.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { isArgv } from "../../supervision/adapter-command.ts";
import { validPrefixes } from "../plans/state-prefixes.ts";

export type Rule = (value: YamlValue) => boolean;

export const oneOf = (names: string): Rule => {
  const all = names.split(" ");
  return (value) => typeof value === "string" && all.includes(value);
};

// The reader defers a float that equals an integer, so an integral number here was written as one.
const whole =
  (low: number, high: number): Rule =>
  (value) =>
    Number.isInteger(value) && Number(value) >= low && Number(value) <= high;
const INT_MAX = 2 ** 31 - 1;
const positive = whole(1, INT_MAX);
const natural = whole(0, INT_MAX);
const flag: Rule = (value) => typeof value === "boolean";
const ratio: Rule = (value) => typeof value === "number" && value >= 0 && value <= 1;
const sources = oneOf("llm local");
const language = pythonRegex(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`);

const group = (rule: Rule, keys: string): [string, Rule][] =>
  keys.split(" ").map((key) => [key, rule]);

const ascii = pythonRegex(String.raw`^[ -~]*\Z`);
const forge = pythonRegex(String.raw`^[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+\Z`, "i");
const listOf =
  (item: Rule): Rule =>
  (value) =>
    Array.isArray(value) && value.every(item);
const named: Rule = (value) =>
  typeof value === "string" && ascii.test(value) && value.trim() !== "";
/** `_forge_repo`: an `owner/name` whose name is not a dot segment. */
const forgeRepo: Rule = (value) =>
  typeof value === "string" &&
  ascii.test(value) &&
  forge.test(value) &&
  ![".", ".."].includes(value.split("/")[1] ?? "");

const repo = pythonRegex(String.raw`^[\p{L}0-9_][\p{L}0-9_.-]*\Z`);
/** Names that are their own `_repo_key`, and no cycle: Python warns about one. */
const aliases: Rule = (value) => {
  if (value === null) return true;
  if (!(value instanceof Map)) return false;
  for (const [old, name] of Array.from(value))
    if (!repo.test(old) || typeof name !== "string" || !repo.test(name) || name === "unknown")
      return false;
  return [...value.keys()].every((start) => {
    const seen = new Set<YamlValue>();
    let at: YamlValue | undefined = start;
    for (; typeof at === "string" && value.has(at); at = value.get(at)) {
      if (seen.has(at)) return false;
      seen.add(at);
    }
    return true;
  });
};

const emptyMap: Rule = (value) => value instanceof Map && value.size === 0;
const producer = pythonRegex(String.raw`^[a-z0-9]+(?:-[a-z0-9]+)*\Z`);
const evidenceFields = new Map<string, Rule>([
  ["enabled", (value) => flag(value) || value === "auto"],
  ["command", (value) => value === "swarmready evidence"],
  ["producer", (value) => typeof value === "string" && producer.test(value)],
  ["repo", (value) => value === null],
  ["timeout_seconds", (value) => typeof value === "number" && value > 0 && value <= 60],
]);
const plainEvidence: Rule = (value) =>
  value === null ||
  (value instanceof Map &&
    [...value].every(([key, item]) => evidenceFields.get(key)?.(item) === true));

export const approvalList: Rule = Array.isArray;

/**
 * Preferences whose value `check` validates and prints nothing for, but for the warnings
 * `preferenceWarnings` adds. Every other preference still has to equal the shipped example.
 */
const RULES = new Map<string, Rule>([
  ["quota.pacing", oneOf("legacy advisory on")],
  ["quota.high_risk_reserve_percent", (v) => typeof v === "number" && v >= 0 && v <= 100],
  ["select.pace_margin_pct", (v) => typeof v === "number" && v >= 0 && v <= 100],
  ...group(
    (v) => typeof v === "number" && v >= 0 && v <= INT_MAX,
    "quota.reading_max_age_minutes select.tie_margin",
  ),
  ["runtime.engine", oneOf("python hybrid ts")],
  ["runtime.engine_install", oneOf("auto ask off")],
  ["runtime.native", flag],
  // The full check validates each entry against the catalog.
  ["approved_emergency", approvalList],
  ["models.avoid", listOf(named)],
  ["catalog.stale_days", (value) => value === null || whole(0, Number.MAX_SAFE_INTEGER)(value)],
  ["retro.upstream_auto", listOf(forgeRepo)],
  [
    "tier_floors",
    (value) =>
      value === null ||
      (value instanceof Map && [...value.values()].every((floor) => typeof floor === "number")),
  ],
  ["daemon.mode", oneOf("off auto on")],
  ["queue_watch.delivery", oneOf("off t3")],
  ["daemon.durability", oneOf("off on")],
  ["daemon.event_capacity", whole(1, 65_536)],
  ["daemon.http_port", whole(0, 65_535)],
  ["daemon.idle_exit_seconds", whole(1, 2_147_483)],
  ["daemon.group_commit_ms", whole(0, 25)],
  ["fleet.supervisor", oneOf("off on")],
  ["fleet.exception_digest_top_k", whole(1, 50)],
  ["fleet.exception_digest_max_tokens", whole(500, 4000)],
  ["tick.outbox_max_bytes", whole(4096, INT_MAX)],
  ["tick.timer_minutes", whole(2, 60)],
  [
    "tick.sources",
    (value) =>
      value === "auto" ||
      sources(value) ||
      (Array.isArray(value) && value.length > 0 && value.every(sources)),
  ],
  ["handback.summary_bytes", whole(256, 65_536)],
  ["supervision.report_progress", oneOf("on-state-change always")],
  ["release.notify", oneOf("active-only all none")],
  ["supervision.snapshot_command", (value) => value === null || isArgv(value)],
  ["supervision.delivery_command", (value) => value === null || isArgv(value)],
  ["evidence_store", plainEvidence],
  ["ledger.layout", oneOf("single")],
  ["review.repo_transfers", emptyMap],
  ["new_conversations", oneOf("ask allow")],
  ["design_checkpoints", oneOf("ask delegate")],
  ["rebalance", oneOf("auto suggest off")],
  ["worker_self_review", oneOf("none cheap full")],
  ["worktree_advisory_path", () => true],
  ["prod_changes", oneOf("delegate direct-on-incident ask")],
  ["prod_window_override", oneOf("ask allow")],
  ["worktrees.retire", oneOf("advise auto off")],
  ["board.language", (value) => typeof value === "string" && language.test(value)],
  ["board.state_prefixes", (value) => validPrefixes(value) !== undefined],
  ["ledger.repo_aliases", aliases],
  ...group(
    positive,
    "tick.interval_minutes tick.stall_minutes tick.max_quiet_ticks tick.pr_hold_hours " +
      "tick.signal_timeout_seconds select.early_handback_window_hours board.stale_hours " +
      "board.owner_question_reminder_hours board.forge_batch_size board.forge_timeout_seconds " +
      "board.issue_growth_days board.thread_id_max_chars ledger.usage_source_bytes " +
      "ledger.usage_max_rows ledger.retention_days ledger.optimistic_attempts " +
      "ledger.daily_min_baseline_rows ledger.index_timeout_ms ledger.index_rebuild_attempts " +
      "history.continuation_hours history.quality_window_minutes history.quality_min_turns " +
      "refusal.max_families selection.receipt_ttl_hours select.measured_cost.min_items " +
      "select.measured_cost.window_days backlog.auto_signal_threshold",
  ),
  ...group(
    natural,
    "tick.jitter_seconds select.early_handback_limit followups.expire_after_days " +
      "board.close_after_days board.forge_cache_ttl_seconds ledger.rotate_bytes " +
      "ledger.usage_rotate_bytes ledger.usage_live_seconds ledger.quota_sample_min_minutes " +
      "relative_reset_lag_minutes refusal.retries worktrees.min_idle_hours " +
      "worktrees.advise_over",
  ),
  ...group(
    flag,
    "handback.auto_classify select.count_design_blocks select.measured_cost.enabled " +
      "board.reconcile ledger.usage_enabled ledger.retention_enabled ledger.index " +
      "history.quality_events report_acks refusal.reword_first usage.flag_unapproved_fast",
  ),
  ...group(
    ratio,
    "ledger.daily_min_ratio ledger.session_export_skip_ratio ledger.context_unknown_window_ratio",
  ),
]);

/**
 * `preferences` that `check` reports nothing about: each leaf is the shipped one (any boolean where a
 * boolean ships) or passes its rule.
 */
export function plainPreferences(
  value: YamlValue,
  example: YamlValue | undefined,
  path = "",
): boolean {
  if (example !== undefined && isDeepStrictEqual(value, example)) return true;
  if (typeof value === "boolean" && typeof example === "boolean") return true;
  const rule = RULES.get(path);
  if (rule !== undefined) return rule(value);
  // The shipped example no longer includes the release namespace.
  const sample = example ?? (path === "release" ? new Map<string, YamlValue>() : undefined);
  if (!(value instanceof Map && sample instanceof Map)) return false;
  return [...value].every(
    ([key, item]) =>
      // A literal dotted key is unknown to Python, not the nested key of the same spelling.
      typeof key === "string" &&
      !key.includes(".") &&
      plainPreferences(item, sample.get(key), path === "" ? key : `${path}.${key}`),
  );
}

const RETIRED = [
  "evidence_store",
  "ledger.layout",
  "ledger.usage_rotate_bytes",
  "ledger.retention_enabled",
  "ledger.retention_days",
  "ledger.session_export_skip_ratio",
  "review.repo_transfers",
  "rebalance",
  "release.notify",
] as const;

/** Called only after the assets pass validation. */
export function retirementWarnings(assets: YamlMap): string[] {
  const keys = RETIRED.filter((key) => preference(assets, key) !== undefined);
  if (keys.length === 0) return [];
  const names = keys.map((key) => `preferences.${key}`).join(", ");
  return [
    "warning: retired keys will stop applying; remove from the assets YAML " +
      `(and any mapping left empty): ${names}`,
  ];
}
