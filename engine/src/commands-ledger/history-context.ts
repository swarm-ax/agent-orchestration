// `history --context` (`_usage_history` and `context_report` in Python). Read only. Quality-event
// shares, refresh comparisons, custom quality preferences, plan owners, fast tiers, runtime
// evidence and the notes that quote Python's own paths defer.
import { join } from "node:path";

import { flagStamp } from "../commands/ledger/clock.ts";
import { metric } from "../commands/ops/usage-codex.ts";
import { lookupIn, MODEL } from "../commands/ops/usage-sessions.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { text, type Flags } from "./argv.ts";
import {
  derivedQuality,
  QUALITY,
  readEvidence,
  requireModelled,
  SIGNALS,
  type Derived,
  type Evidence,
} from "./history-evidence.ts";
import { deferNow, handled, refuse, type LedgerCommandResult } from "./types.ts";

const CAP = 10;
const MINIMUM = 5;
const UNKNOWN_RATIO = 0.5;
/** Preferences whose configured values Python validates; only their defaults are ported. */
const DEFAULTED = [
  "history.quality_events",
  "history.quality_signals",
  "history.quality_window_minutes",
  "history.quality_min_turns",
  "ledger.context_unknown_window_ratio",
];

type Row = Evidence["rows"][number];
type Obj = Record<string, unknown>;
const map = (value: unknown): Obj =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};
const valueOf = (row: Row | undefined, key: string): number | undefined =>
  metric(map(map(row?.usage)[key]).value);

/** Python `format(x, ".6g")` of a mean of counters: ties on the exact value go to even. */
function general(value: number): string {
  if (value === 0) return "0";
  const [mantissa = "", power = ""] = value.toExponential(20).split("e");
  const digits = mantissa.replace(".", "");
  const rest = digits.slice(6);
  let head = Number(digits.slice(0, 6));
  const tie = rest === "5".padEnd(rest.length, "0");
  if (tie ? head % 2 === 1 : rest >= "5") head++;
  let exponent = Number(power);
  if (head === 1_000_000) [head, exponent] = [100_000, exponent + 1];
  const six = String(head);
  const trim = (shown: string): string => {
    let end = shown.length;
    while (shown[end - 1] === "0") end--;
    return shown.slice(0, shown[end - 1] === "." ? end - 1 : end);
  };
  if (exponent >= 6)
    return `${trim(`${six.slice(0, 1)}.${six.slice(1)}`)}e+${String(exponent).padStart(2, "0")}`;
  // A mean of integers is 0 or at least 1 / rows, far above where `g` turns to exponents.
  if (exponent < -4) return deferNow("a tiny mean");
  if (exponent < 0) return trim(`0.${"0".repeat(-exponent - 1)}${six}`);
  return exponent === 5 ? six : trim(`${six.slice(0, exponent + 1)}.${six.slice(exponent + 1)}`);
}

function average(values: readonly number[]): string {
  const sum = values.reduce((total, value) => total + value, 0);
  return sum <= Number.MAX_SAFE_INTEGER ? general(sum / values.length) : deferNow("sum past 2**53");
}

/** `_context_bucket`, keyed so that the text order is Python's tuple order. */
function bucketOf(row: Row, window: number | undefined): string {
  const tokens = valueOf(row, "context_input_tokens");
  if (tokens === undefined) return "20unknown context";
  if (window === undefined || window === 0) return "10unknown window";
  if (tokens > 2 ** 50) deferNow("context past 2**50");
  const quartile = Math.min(4, Math.floor((tokens * 4) / window));
  const label = quartile < 4 ? `${quartile * 25}–<${(quartile + 1) * 25}%` : "≥100%";
  return `0${quartile}${label}`;
}

type Rate = [positive: number, total: number];

/** `_format_quality`: one line per bucket, and the signals too sparse to compare. */
function qualityLines(
  rows: readonly Row[],
  buckets: readonly string[],
  derived: Derived,
  hide: boolean,
) {
  const coverage = new Map<string, Rate[]>();
  const assessed = new Set<string>();
  const lines = [...new Set(buckets)].sort().map((bucket) => {
    const group = buckets.flatMap((found, at) => (found === bucket ? [at] : []));
    const metrics = SIGNALS.map((signal) => {
      const eligible = group.filter((at) => derived.signals[at]?.has(signal) === true).length;
      if (eligible > 0) assessed.add(signal);
      const known = group.flatMap((at) => metric(map(rows[at]?.quality)[signal]) ?? []);
      const observed = known.filter((value) => value > 0).length;
      const inferred = group.filter((at) => derived.signals[at]?.get(signal) === true).length;
      if (bucket.startsWith("0")) {
        const rates: [string, Rate][] = [
          ["observed", [observed, known.length]],
          ["derived", [inferred, eligible]],
        ];
        for (const [kind, rate] of rates)
          coverage.set(`${signal} ${kind}`, [...(coverage.get(`${signal} ${kind}`) ?? []), rate]);
      }
      const share = eligible > 0 ? `${inferred}/${eligible}` : "n/a";
      return `${QUALITY[signal]} observed ${observed}/${known.length} derived ${share}`;
    });
    const contexts = group.flatMap((at) => valueOf(rows[at], "context_input_tokens") ?? []);
    const estimated = group.filter(
      (at) => map(map(rows[at]?.usage).context_input_tokens).provenance === "estimated",
    ).length;
    const size =
      contexts.length > 0 && !hide
        ? `; mean context ${average(contexts)} tokens (${estimated} estimated)`
        : "";
    return `${bucket.slice(2)}: ${group.length} turn(s)${size}; ${metrics.join(", ")}`;
  });
  const comparable = (rates: Rate[] = []): boolean => {
    const positives = rates.filter(([, total]) => total >= MINIMUM).map(([positive]) => positive);
    return positives.length >= 2 && positives.reduce((a, b) => a + b, 0) >= MINIMUM;
  };
  const sparse = SIGNALS.filter(
    (signal) =>
      !["observed", "derived"].some((kind) => comparable(coverage.get(`${signal} ${kind}`))),
  );
  return { lines, sparse, assessed };
}

type Source = { folder: string; assets: YamlMap };

/** Each row's stored window, else the catalog's for its model. */
function windowsOf(rows: readonly Row[], folder: string) {
  const lookup = lookupIn(join(folder, "assets.yaml"));
  const unknown: (string | undefined)[] = [];
  const windows = rows.map((row) => {
    const model = typeof row.model === "string" && MODEL.test(row.model) ? row.model : undefined;
    let window = valueOf(row, "context_window");
    if ((window === undefined || window === 0) && model !== undefined)
      window = metric(lookup(model)?.get("context_window"), 1);
    if (window === undefined || window === 0) unknown.push(model);
    return window;
  });
  return { windows, unknown };
}

/** `context_report` and the closing notes of `_context_history_lines`. */
function contextLines(evidence: Evidence, folder: string, flags: Flags): string[] {
  const { rows } = evidence;
  const now = flags.has("--now") ? Date.parse(flagStamp(text(flags, "--now"))) : Date.now();
  const { windows, unknown } = windowsOf(rows, folder);
  const buckets = rows.map((row, at) => bucketOf(row, windows[at]));
  const derived = derivedQuality(evidence, now / 1000);
  const quality = qualityLines(rows, buckets, derived, flags.has("--hide-amounts"));
  const full = flags.has("--full") || quality.lines.length <= CAP;
  const dates = SIGNALS.map((signal) => {
    const since = derived.starts.get(signal);
    const day =
      since === undefined
        ? "n/a"
        : new Date(Math.floor(Math.round(since * 1e6) / 1000)).toISOString().slice(0, 10);
    return `${QUALITY[signal]} ${day}`;
  });
  const lines = [
    "refreshes: 0; matched pairs: 0",
    "quality by context window share (positive turns / observed assessments or eligible turns):",
    ...(full
      ? quality.lines
      : [
          ...quality.lines.slice(0, CAP),
          `… ${quality.lines.length - CAP} more (rerun with --full)`,
        ]),
    `quality coverage from (UTC): ${dates.join(", ")}`,
  ];
  if (quality.sparse.length > 0)
    lines.push(
      `quality coverage: sparse ${quality.sparse.map((s) => QUALITY[s]).join(", ")} (minimum ${MINIMUM} turns in each of two buckets and ${MINIMUM} positives across covered buckets)`,
    );
  const warn = unknown.length > rows.length * UNKNOWN_RATIO;
  // The local-catalog note and the commands after it quote Python's own paths.
  if (warn && unknown.some((model) => model !== undefined))
    deferNow("the unknown-window note needs Python");
  if (warn)
    lines.push(
      "note: cannot bucket rows without a model or stored window; recapture with the effective model",
    );
  const missing = quality.sparse.filter(
    (signal) => !quality.assessed.has(signal) || !derived.inRange.has(signal),
  );
  if (missing.length > 0) {
    if (derived.unlinked === rows.length) deferNow("the recapture command needs Python");
    const names = missing.map((signal) => QUALITY[signal]).join(", ");
    return [
      ...lines,
      `note: no eligible events for ${names}; see preferences.history.quality_signals`,
      `action: log configured events with review-round, escalate or log, or enable preferences.ledger.usage_enabled for claims; capture ${MINIMUM} new eligible turns per bucket`,
    ];
  }
  return [
    ...lines,
    warn
      ? "action: recapture model-less turns with usage --model when the source omits the effective model"
      : `ok: ${rows.length} orchestrator turn(s)`,
  ];
}

export function contextView(flags: Flags, source: Source): LedgerCommandResult {
  if (text(flags, "--role") !== "orchestrator") refuse("use history --role orchestrator --context");
  const last = flags.has("--last") ? Number(text(flags, "--last")) : undefined;
  if (last !== undefined && last < 1)
    refuse("use a positive --last and use --by model only with history --usage");
  if (flags.has("--quality-events")) deferNow("quality-event shares need Python");
  const evidence = readEvidence(source.folder, text(flags, "--ref"));
  if (DEFAULTED.some((key) => preference(source.assets, key) !== undefined))
    deferNow("quality preferences need Python");
  if (last !== undefined) evidence.rows = evidence.rows.slice(-last);
  if (evidence.rows.length === 0) return handled(0, ["ok: no matching usage rows"]);
  requireModelled(source.folder, evidence);
  const lines = contextLines(evidence, source.folder, flags);
  if (!lines.every((line) => line.isWellFormed())) deferNow("lone surrogate");
  return handled(0, lines);
}
