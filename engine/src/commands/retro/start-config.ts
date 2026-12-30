// The `--if-due` settings of `log --event retro --phase start` (`_retro_policy`, `_retro_options`).
import { join } from "node:path";

import { deferNow, refuse } from "../../commands-retro/types.ts";
import { preference, preferenceNumber, preferenceString, type Policy } from "../../core/entry.ts";
import { openPolicy } from "../../host/policy.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { PyFloat, type PyJson } from "../landing/forge/py-json.ts";
import type { LogAssets } from "../ledger/log-assets.ts";
import { repoOf, toplevel } from "../ledger/log-repo.ts";
import { compatibility, typed } from "../review/round-policy.ts";
import { isAbsent } from "../shared/sandbox.ts";

type Where = { cwd: string; env: Readonly<Record<string, string | undefined>> };

/** `RETRO_BYPASS`: how many of P0..P3 count as urgent. */
const BYPASS: Readonly<Record<string, number>> = {
  off: 0,
  critical: 1,
  high: 2,
  medium: 3,
  low: 4,
};
const SEVERITIES = ["P0", "P1", "P2", "P3"];
const MAX_INT = 2 ** 31 - 1;
const FLOAT_GAP = pythonRegex(String.raw`min_gap_hours["']?\s*:\s*[0-9]+\.`);

/** A whole number from `min`, as `_POSITIVE_INT` and `_RETRY_COUNT` take it. */
const whole = (value: unknown, min: number): boolean =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= MAX_INT;
const flag = (value: unknown): boolean => typeof value === "boolean";
const ratio = (value: unknown): boolean => {
  const number = value instanceof PyFloat ? value.value : value;
  return typeof number === "number" && number >= 0 && number <= 1;
};
const bypass = (value: unknown): boolean =>
  typeof value === "string" && Object.hasOwn(BYPASS, value);

/** The `Retro` policy checks of `_PROCESS_MAPS`: one invalid value drops the whole field. */
const CHECKS: Readonly<Record<string, (value: unknown) => boolean>> = {
  advise_on_land: flag,
  advise_on_item_done: flag,
  gate_manual_clear_ratio: ratio,
  gate_min_resolved: (value) => whole(value, 1),
  max_groups_per_day: (value) => whole(value, 1),
  min_gap_hours: (value) => whole(value, 0),
  bypass_severity: bypass,
  reservation_hours: (value) => whole(value, 1),
  hold_dedupe_minutes: (value) => whole(value, 0),
  cap_exempt_severity: (value) =>
    typeof value === "string" && ["off", "critical", "high"].includes(value),
};

export type Config = { gap: number; urgent: readonly string[] };

/** The `Retro` options a repository policy sets, each checked as `_PROCESS_MAPS` checks it. */
function retroOptions(policy: Policy): ReadonlyMap<string, PyJson> {
  const raw = policy.fields.get("Retro");
  const options = raw === undefined ? undefined : typed("Retro", raw)?.[0];
  if (options === undefined) {
    if (raw !== undefined)
      refuse("correct the Retro configuration and rerun log", "unreadable Retro policy");
    return new Map();
  }
  for (const [name, value] of Array.from(options))
    if (CHECKS[name]?.(value) !== true)
      refuse("correct the Retro configuration and rerun log", "invalid Retro policy value");
  return options;
}

/** `_project_options(root)["Retro"]`, as `retroOptions` reads it. */
export const retroOptionsAt = (root: string): ReadonlyMap<string, PyJson> =>
  retroOptions(openPolicy(root));

/** `_retro_policy`: the checkout's `Retro` options, only when the checkout is `repo`'s own. */
function retroPolicy(env: Where, assets: LogAssets, repo: string): ReadonlyMap<string, PyJson> {
  const root = toplevel(env) ?? env.cwd;
  if ([".agents/orchestration.md", "AGENTS.md"].every((file) => isAbsent(join(root, file))))
    return new Map();
  const policy = openPolicy(root);
  if (!policy.found || repoOf("", env, assets.repoKey) !== repo) return new Map();
  compatibility(root);
  return retroOptions(policy);
}

/** `_retro_options`, for the gap and the severity that `--if-due` reads. */
export const configOf = (env: Where, assets: LogAssets, repo: string): Config =>
  configWith(assets, () => retroPolicy(env, assets, repo));

/** `_retro_options` over the `Retro` options `project` reads, for the gap and the urgent rows. */
export function configWith(
  assets: Pick<LogAssets, "assets" | "text">,
  project: () => ReadonlyMap<string, PyJson>,
): Config {
  const overlays = assets.assets.get("harnesses");
  if (overlays instanceof Map)
    for (const scope of overlays.values()) {
      const own = scope instanceof Map ? scope.get("preferences") : undefined;
      if (own instanceof Map && own.has("retro")) deferNow("a harness overlay sets retro");
    }
  if (FLOAT_GAP.test(assets.text)) deferNow("assets need Python to read");
  const options = project();
  // One type per lookup: a union of the policy's and the assets' values has no native layout.
  const checked = (key: string): void => {
    const set = preference(assets.assets, `retro.${key}`);
    if (set !== undefined && CHECKS[key]?.(set) !== true)
      refuse("correct the Retro configuration and rerun log", `invalid retro.${key}`);
  };
  checked("bypass_severity");
  const named = options.get("bypass_severity");
  const urgent =
    typeof named === "string"
      ? named
      : preferenceString(assets.assets, "retro.bypass_severity", "high");
  checked("min_gap_hours");
  const own = options.get("min_gap_hours");
  return {
    gap: typeof own === "number" ? own : preferenceNumber(assets.assets, "retro.min_gap_hours", 6),
    urgent: SEVERITIES.filter((_, index) => index < (BYPASS[urgent] ?? SEVERITIES.length)),
  };
}
