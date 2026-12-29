import { preference, type YamlMap } from "../../core/entry.ts";
import { checkStorage, rotateAt, STORAGE_KEYS } from "../ledger/log-assets.ts";
import { ROTATE_BYTES } from "../ledger/store.ts";
import { parsePolicyJsonObject } from "../selection/io.ts";
import { MAPS } from "../selection/policy-fields.ts";
import { typedField } from "../selection/policy-typed.ts";
import { deferNow } from "../selection/types.ts";
import { finish, words, type OpsContext } from "./result.ts";

export type UsageBounds = { usage_source_bytes?: number; usage_max_rows?: number };
export type UsagePolicy = UsageBounds & { usage_enabled?: boolean };

export function parseUsagePolicy(raw: string, root: string, ctx: OpsContext): UsagePolicy {
  const invalid = (): never =>
    finish(1, [
      "error: 1 problem(s); action: pass a readable checkout with a valid UTF-8 Ledger policy",
    ]);
  const parsed = parsePolicyJsonObject(raw) ?? invalid();
  const zone = parsed.get("daily_timezone");
  // Let Python resolve names that depend on a different zone database.
  const named = typeof zone === "string" && zone !== "local" && zone !== "UTC";
  const checked = typedField("Ledger", raw, root, (_, fields) => {
    const known = MAPS.get("Ledger") ?? {};
    if (Object.keys(fields).some((key) => key !== "daily_timezone" && !Object.hasOwn(known, key)))
      deferNow("unknown policy option");
    return fields;
  });
  if (named && (ctx.env.PYTHONTZPATH !== undefined || checked.errors.length > 0))
    deferNow("the checkout time zone needs Python");
  if (checked.errors.length) invalid();
  const result: UsagePolicy = {};
  parsed.forEach((value, key) => {
    if (key === "usage_enabled" && typeof value === "boolean") result[key] = value;
    if ((key === "usage_max_rows" || key === "usage_source_bytes") && typeof value === "number")
      result[key] = value;
  });
  return result;
}

export function checkUsageLedger(raw: YamlMap, assets: YamlMap, splitImport: boolean): void {
  // Reporting and friction defaults do not change usage rows or the destination stream.
  const allowed = words(
    "usage_enabled repo_aliases usage_max_rows usage_source_bytes daily_min_ratio daily_min_baseline_rows daily_timezone friction_default_category friction_default_severity context_unknown_window_ratio quota_sample_min_minutes",
  );
  allowed.push("retention_enabled", "retention_days", "usage_rotate_bytes", "optimistic_attempts");
  if (splitImport) allowed.push("layout");
  else {
    // Storage is shared across harnesses. The writer already defers at the default
    // threshold, so a disabled or larger threshold cannot require earlier rotation.
    const threshold = rotateAt(raw);
    allowed.push(...STORAGE_KEYS.filter((key) => key !== "layout" && key !== "rotate_bytes"));
    if (threshold === 0 || threshold >= ROTATE_BYTES) allowed.push("rotate_bytes");
  }
  for (const layout of [preference(raw, "ledger"), preference(assets, "ledger")]) {
    if (layout === undefined || layout === null) continue;
    if (
      !(layout instanceof Map) ||
      [...layout.keys()].some(
        (key) =>
          !allowed.includes(key) &&
          !(key === "layout" && layout.get(key) === "single") &&
          !(key === "usage_live_seconds" && layout.get(key) === 300),
      )
    )
      deferNow("other ledger preferences change what is written");
  }
  if (!splitImport) checkStorage(raw);
}
