// `history --context` (`_usage_history` and `context_report` in Python). Read only.
import { dirname, resolve } from "node:path";

import { flagStamp } from "../commands/ledger/clock.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { openCatalog } from "../host/catalog.ts";
import { pythonRegex } from "../parity/regex.ts";
import { readRegularFile, statSync } from "../regular-file.ts";
import { resolver, type CatalogModel, type Resolve } from "../reviewer-selection/entry.ts";
import { text, type Flags } from "./argv.ts";
import * as ev from "./history-context-evidence.ts";
import { deferNow, handled, refuse, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const [MINIMUM, UNKNOWN_RATIO, MAX_LOCAL] = [5, 0.5, 1024 * 1024];
const MODEL = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}\Z`);
const ODD_WINDOW = pythonRegex(
  String.raw`context_window(?!["']?[ \t]*:[ \t]*[0-9]+[ \t]*(?:[,}\]#\r\n]|\Z))`,
);
const DEFAULTED =
  "history.quality_events history.quality_window_minutes history.quality_min_turns ledger.context_unknown_window_ratio".split(
    " ",
  );
const TRIM = pythonRegex(String.raw`\.?0+\Z`);
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/** Python `format(x, ".6g")` of a mean of counters: ties on the exact value go to even. */
function general(value: number): string {
  if (value === 0) return "0";
  const [mantissa = "", power = ""] = value.toExponential(20).split("e");
  const digits = mantissa.replace(".", "");
  const rest = digits.slice(6);
  let head = Number(digits.slice(0, 6));
  if (rest === "5".padEnd(rest.length, "0") ? head % 2 === 1 : rest >= "5") head++;
  let exp = Number(power);
  if (head === 1_000_000) [head, exp] = [100_000, exp + 1];
  const six = String(head);
  const trim = (s: string): string => s.replace(TRIM, "");
  if (exp >= 6)
    return `${trim(`${six.slice(0, 1)}.${six.slice(1)}`)}e+${String(exp).padStart(2, "0")}`;
  if (exp < -4) return deferNow("a tiny mean");
  if (exp < 0) return trim(`0.${"0".repeat(-exp - 1)}${six}`);
  return exp === 5 ? six : trim(`${six.slice(0, exp + 1)}.${six.slice(exp + 1)}`);
}

const average = (values: readonly number[]): string => {
  const sum = values.reduce((a, b) => a + b, 0);
  return sum <= Number.MAX_SAFE_INTEGER ? general(sum / values.length) : deferNow("sum past 2**53");
};

function modelLookup(env: LedgerEnv): (model: string) => CatalogModel | undefined {
  let resolveModel: Resolve | undefined;
  const local = resolve(dirname(resolve(env.cwd, env.assetsPath)), "catalog.local.yaml");
  return (model) => {
    if (resolveModel === undefined) {
      const info = statSync(local, { throwIfNoEntry: false });
      if (info !== undefined && (!info.isFile() || info.size > MAX_LOCAL))
        deferNow("local catalog is not a plain file");
      if (info !== undefined && ODD_WINDOW.test(strictUtf8.decode(readRegularFile(local))))
        deferNow("this context_window form needs Python");
      resolveModel = resolver(
        openCatalog({ cwd: env.cwd, assetsPath: env.assetsPath, env: env.env ?? {} }),
      );
    }
    return resolveModel(model, true, true)[0];
  };
}

function bucketOf(row: ev.UsageRow, window: number | undefined): string {
  if (row.tokens === undefined) return "20unknown context";
  if (window === undefined || window === 0) return "10unknown window";
  if (row.tokens > 2 ** 50) deferNow("context past 2**50");
  const q = Math.min(4, Math.floor((row.tokens * 4) / window));
  return `0${q}${q < 4 ? `${q * 25}–<${(q + 1) * 25}%` : "≥100%"}`;
}

type Rate = [positive: number, total: number];

function qualityLines(
  rows: readonly ev.UsageRow[],
  buckets: readonly string[],
  derived: ev.Derived,
  hide: boolean,
) {
  const grouped = new Map<string, number[]>();
  buckets.forEach((b, at) => ev.push(grouped, b, at));
  const cov: [Rate[], Rate[]][] = ev.SIGNAL_NAMES.map((): [Rate[], Rate[]] => [[], []]);
  let assessed = 0;
  const lines = [...grouped.keys()].sort().map((bucket) => {
    const group = grouped.get(bucket) ?? [];
    const metrics = ev.SIGNAL_NAMES.map((name, i) => {
      let [elig, known, obs, inf] = [0, 0, 0, 0];
      for (const at of group) {
        const m = derived.masks[at] ?? 0;
        if ((m & (1 << i)) !== 0) {
          elig++;
          if ((m & (8 << i)) !== 0) inf++;
        }
        const q = rows[at]?.quality[i];
        if (q !== undefined) {
          known++;
          if (q > 0) obs++;
        }
      }
      if (elig > 0) assessed |= 1 << i;
      if (bucket.startsWith("0")) {
        cov[i]?.[0].push([obs, known]);
        cov[i]?.[1].push([inf, elig]);
      }
      return `${name} observed ${obs}/${known} derived ${elig > 0 ? `${inf}/${elig}` : "n/a"}`;
    });
    const ctx = group.flatMap((at) => (rows[at]?.tokens === undefined ? [] : [rows[at].tokens]));
    const est = group.filter((at) => rows[at]?.estimated === true).length;
    const size =
      ctx.length > 0 && !hide ? `; mean context ${average(ctx)} tokens (${est} estimated)` : "";
    return `${bucket.slice(2)}: ${group.length} turn(s)${size}; ${metrics.join(", ")}`;
  });
  const ok = (rates: Rate[] = []): boolean => {
    const pos = rates.filter(([, total]) => total >= MINIMUM).map(([p]) => p);
    return pos.length >= 2 && pos.reduce((a, b) => a + b, 0) >= MINIMUM;
  };
  return { lines, sparse: [0, 1, 2].filter((i) => !ok(cov[i]?.[0]) && !ok(cov[i]?.[1])), assessed };
}

function contextLines(evidence: ev.Evidence, env: LedgerEnv, flags: Flags): string[] {
  const { rows } = evidence;
  const now =
    (flags.has("--now") ? ev.seconds(flagStamp(text(flags, "--now"))) : undefined) ??
    Date.now() / 1000;
  const lookup = modelLookup(env);
  const unknown: (string | undefined)[] = [];
  const buckets = rows.map((row) => {
    const model = typeof row.model === "string" && MODEL.test(row.model) ? row.model : undefined;
    let window = row.window;
    if ((window === undefined || window === 0) && model !== undefined)
      window = ev.metric(lookup(model)?.get("context_window"), 1);
    if (window === undefined || window === 0) unknown.push(model);
    return bucketOf(row, window);
  });
  const eventView = flags.has("--quality-events");
  const derived = ev.derivedQuality(evidence, now, eventView ? buckets : undefined);
  const quality = qualityLines(rows, buckets, derived, flags.has("--hide-amounts"));
  const dates = ev.SIGNAL_NAMES.map((name, i) => {
    const since = derived.starts[i];
    return `${name} ${since === undefined ? "n/a" : new Date(Math.floor(Math.round(since * 1e6) / 1000)).toISOString().slice(0, 10)}`;
  });
  const lines = [
    "refreshes: 0; matched pairs: 0",
    "quality by context window share (positive turns / observed assessments or eligible turns):",
    ...quality.lines,
  ];
  if (eventView)
    lines.push(
      "quality events by context window share (positive / matching configured events):",
      ...derived.eventLines,
    );
  lines.push(`quality coverage from (UTC): ${dates.join(", ")}`);
  if (quality.sparse.length > 0)
    lines.push(
      `quality coverage: sparse ${quality.sparse.map((i) => ev.SIGNAL_NAMES[i]).join(", ")} (minimum ${MINIMUM} turns in each of two buckets and ${MINIMUM} positives across covered buckets)`,
    );
  const warn = unknown.length > rows.length * UNKNOWN_RATIO;
  if (warn && unknown.some((m) => m !== undefined))
    deferNow("the unknown-window note needs Python");
  if (warn)
    lines.push(
      "note: cannot bucket rows without a model or stored window; recapture with the effective model",
    );
  const missing = quality.sparse.filter(
    (i) => (quality.assessed & (1 << i)) === 0 || (derived.inRange & (1 << i)) === 0,
  );
  if (missing.length > 0) {
    if (derived.unlinked === rows.length) deferNow("the recapture command needs Python");
    return [
      ...lines,
      `note: no eligible events for ${missing.map((i) => ev.SIGNAL_NAMES[i]).join(", ")}; see preferences.history.quality_signals`,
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

export function contextView(
  flags: Flags,
  source: { folder: string; assets: YamlMap; checkTiers(): void },
  env: LedgerEnv,
): LedgerCommandResult {
  if (flags.has("--quality-events") && flags.has("--no-quality-events"))
    deferNow("exclusive view flags");
  if (text(flags, "--role") !== "orchestrator") refuse("use history --role orchestrator --context");
  const last = flags.has("--last") ? Number(text(flags, "--last")) : undefined;
  if (last !== undefined && last < 1)
    refuse("use a positive --last and use --by model only with history --usage");
  if (preference(source.assets, "history.quality_signals") !== undefined)
    deferNow("quality preferences need Python");
  const evidence = ev.readEvidence(
    source.folder,
    source.assets,
    text(flags, "--ref"),
    last,
    flags.has("--quality-events"),
  );
  if (evidence.rows.length === 0) return handled(0, ["ok: no matching usage rows"]);
  if (DEFAULTED.some((key) => preference(source.assets, key) !== undefined))
    deferNow("quality preferences need Python");
  ev.requireModelled(source.folder, () => source.checkTiers(), evidence);
  const lines = contextLines(evidence, env, flags);
  if (!lines.every((line) => line.isWellFormed())) deferNow("lone surrogate");
  return handled(0, lines);
}
