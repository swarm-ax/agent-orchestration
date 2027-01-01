// The ledger storage settings the review append reads: `command_settings` (orch_ledger.py) for a
// single-layout ledger by default, with `log`'s checks. `preferences.ledger` is a closed list: the keys the
// append never reads are left as they are, `rotate_bytes` sets where the ledger rotates, the layout
// and index keys must hold the values the port behaves as, and every other key defers.
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  checkOverlays,
  checkStorage,
  oddStorageText,
  rotateAt,
  STORAGE_KEYS,
} from "../ledger/log-assets.ts";
import { appendStream } from "../ledger/ordered-store.ts";
import { ROTATE_BYTES } from "../ledger/store.ts";
import { Defer } from "./report-text.ts";

/** The assets the round read, parsed with Python's numerals, and the text they came from. */
export interface StorageAssets {
  readonly map: YamlMap;
  readonly text: string;
}

/**
 * Keys only other commands read: usage telemetry (the usage import), repository aliases (they set
 * the row's repo before it reaches the writer), retention, the daily report, friction defaults and
 * quota samples.
 */
const READ_ONLY: readonly string[] = [
  "usage_enabled",
  "usage_source_bytes",
  "usage_max_rows",
  "repo_aliases",
  "retention_enabled",
  "retention_days",
  "daily_min_baseline_rows",
  "daily_min_ratio",
  "daily_timezone",
  "friction_default_category",
  "friction_default_severity",
  "quota_sample_min_minutes",
];

/** A line with a `#` anywhere before `rotate_bytes`: `log`'s plain-digits check skips the rest of
 *  that line as a comment, yet YAML reads a `#` inside quotes or with no space before it as part of
 *  a scalar, and a float rotation there would read as an integer (rw-r1 F3, rw-r2 R2-1). */
const HASH_BEFORE = pythonRegex(String.raw`^[^\n]*#[^\n]*rotate_bytes`, "m");

function check(
  assets: StorageAssets,
  env: Readonly<Record<string, string | undefined>>,
  ordered: boolean,
): number {
  if (!["", "0", "1"].includes(env.AO_LEDGER_INDEX ?? ""))
    throw new Defer("AO_LEDGER_INDEX is invalid");
  checkOverlays(assets.map);
  const ledger = preference(assets.map, "ledger");
  // _preference_value stops at a non-mapping, so every nested setting uses its default.
  if (!(ledger instanceof Map)) return ROTATE_BYTES;
  for (const key of ledger.keys())
    if (
      !(ordered && key === "usage_rotate_bytes") &&
      !READ_ONLY.includes(key) &&
      !STORAGE_KEYS.includes(key)
    )
      throw new Defer(`ledger.${key} needs Python`);
  if (oddStorageText(assets.text) || HASH_BEFORE.test(assets.text))
    throw new Defer("assets need Python to read");
  checkStorage(assets.map, false, ordered);
  return rotateAt(assets.map);
}

/** The size at which the review append rotates the ledger (0 is never), or a defer. */
export function reviewRotation(
  assets: StorageAssets,
  env: Readonly<Record<string, string | undefined>>,
  ordered = false,
): number {
  try {
    return check(assets, env, ordered);
  } catch (error) {
    if (error instanceof Defer) throw error;
    // `log`'s checks end the command with their own deferral; the round defers the same way.
    throw new Defer("the assets set ledger storage options", { cause: error });
  }
}

export function appendReviewStream(
  assets: StorageAssets,
  real: string,
  options: Omit<Parameters<typeof appendStream>[1], "split" | "telemetry" | "usageRotateAt">,
  lines: Parameters<typeof appendStream>[2],
): void {
  appendStream(
    real,
    {
      ...options,
      split: preference(assets.map, "ledger.layout") === "split",
      telemetry: false,
      usageRotateAt: 0,
    },
    lines,
  );
}
