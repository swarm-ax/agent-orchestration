import { historyProjections } from "../commands-routing/reviewer-pacing.ts";
import { flagStamp } from "../commands/ledger/clock.ts";
import { historyAssets } from "../commands/ledger/history-assets.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { printable, utf8Io } from "../host/text.ts";
import { truthy } from "../reviewer-selection/entry.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { checkModels } from "./history-calibration-inputs.ts";
import { deferNow, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const PACING: Spec = {
  command: "history",
  valued: { "--now": null },
  switches: ["--pacing", "--full"],
  required: ["--pacing"],
};

function shown(name: string): string {
  const points = Array.from(name);
  return points.length <= 40 ? name : points.slice(0, 39).join("") + "…";
}

function objectList(value: unknown): YamlMap[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is YamlMap => entry instanceof Map)
    : [];
}

function scopes(pool: YamlMap): YamlMap[] {
  if (truthy(pool.get("pay_per_use"))) deferNow("metered history pacing needs Python");
  return objectList(pool.get("groups")).filter(
    (group) =>
      !truthy(group.get("exhausted_models")) ||
      ["status", "used_percent", "window", "windows", "exhausted_until", "resets_at"].some((key) =>
        group.has(key),
      ),
  );
}

/** Admit only exact timestamp and numeric spellings the shared projection can represent. */
function validateWindow(window: YamlMap): void {
  for (const key of ["resets_at", "observed_at"]) {
    const value = window.get(key);
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") deferNow("pacing timestamp needs Python");
    flagStamp(value);
  }
  if (Object.is(window.get("used_percent"), -0)) deferNow("pacing percentage needs Python");
}

function validateTimes(scope: YamlMap): void {
  validateWindow(scope);
  for (const window of objectList(scope.get("windows"))) validateWindow(window);
}

function groupRows(
  name: string,
  pool: YamlMap,
  group: YamlMap | undefined,
  now: number,
  assets: YamlMap,
): string[] {
  if (group !== undefined) validateTimes(group);
  const groupName = group?.get("name");
  if (groupName !== undefined && groupName !== null && typeof groupName !== "string")
    return deferNow("pacing group name needs Python");
  const label =
    groupName === undefined || groupName === null || groupName === "" ? "group" : groupName;
  const title = group === undefined || group.size === 0 ? name : name + "/" + shown(label);
  const projections = historyProjections(pool, group, { ms: now, offsetMinutes: 0 }, assets);
  if (projections.length === 0) return [title + ": projection unavailable"];
  const offsets = new Map<string, string>();
  return projections
    .sort((a, b) =>
      a.label === b.label ? a.reset - b.reset || a.value - b.value : a.label < b.label ? -1 : 1,
    )
    .map(({ label: window, resetText, value }) => {
      if (typeof resetText !== "string" || (value * 10) % 1 === 0.5 || value >= 1e21)
        return deferNow("pacing projection format needs Python");
      const stamp = flagStamp(resetText);
      const key = JSON.stringify([window, Date.parse(stamp), value]);
      const previous = offsets.get(key);
      if (previous !== undefined && previous !== stamp) deferNow("ambiguous pacing reset offset");
      offsets.set(key, stamp);
      return `${title}: ${value.toFixed(1)}% projected by ${stamp} (${window})`;
    });
}

export function pacingHistory(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  const flags = parseFlags(PACING, argv);
  const locale = env.env ?? deferNow("pacing environment unavailable");
  utf8Io(locale);
  const { assets } = historyAssets(env.cwd, env.assetsPath, locale, undefined, true, true);
  checkModels(preference(assets, "models"));
  const stamp = text(flags, "--now");
  const now = flags.has("--now") ? Date.parse(flagStamp(stamp)) : Date.now();
  const mode = preference(assets, "quota.pacing");
  const age = preference(assets, "quota.reading_max_age_minutes");
  if (age !== undefined && (typeof age !== "number" || !Number.isFinite(age) || age < 0))
    deferNow("pacing reading age needs Python");
  const pools = objectList(assets.get("providers"))
    .flatMap((pool) => {
      const name = pool.get("id");
      return typeof name === "string" ? [{ pool, name }] : [];
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name === b.name ? 0 : 1));
  const entries = new Set<string>();
  for (const { pool, name } of pools) {
    validateTimes(pool);
    const title = shown(name);
    const groups = scopes(pool);
    if (groups.length === 0)
      for (const row of groupRows(title, pool, undefined, now, assets)) entries.add(row);
    for (const group of groups)
      for (const row of groupRows(title, pool, group, now, assets)) entries.add(row);
  }
  const report = [...entries];
  const lines =
    flags.has("--full") || report.length <= 10
      ? report
      : [...report.slice(0, 10), `… ${report.length - 10} more (rerun with --full)`];
  lines.push(
    `ok: quota pacing ${mode === "legacy" || mode === "on" ? mode : "advisory"}; ${report.length} pool/window entries`,
  );
  printable(lines.join("\n") + "\n", locale);
  return handled(0, lines);
}
