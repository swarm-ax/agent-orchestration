import { historyProjections } from "../commands-routing/reviewer-pacing.ts";
import { flagStamp } from "../commands/ledger/clock.ts";
import { historyAssets } from "../commands/ledger/history-assets.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { printable, utf8Io } from "../host/text.ts";
import { pythonRegex } from "../parity/regex.ts";
import { truthy } from "../reviewer-selection/entry.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { checkModels } from "./history-calibration-inputs.ts";
import { handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const TRAILING_ZEROES = pythonRegex(String.raw`0+\Z`);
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
  if (truthy(pool.get("pay_per_use"))) return [];
  return objectList(pool.get("groups")).filter(
    (group) =>
      !truthy(group.get("exhausted_models")) ||
      ["status", "used_percent", "window", "windows", "exhausted_until", "resets_at"].some((key) =>
        group.has(key),
      ),
  );
}

function pyGroupLabel(value: unknown): string {
  if (value === undefined || value === null || value === "" || value === false || value === 0)
    return "group";
  if (value === true) return "True";
  return typeof value === "string" || typeof value === "number" ? String(value) : "group";
}

const FLOAT_BUF = new ArrayBuffer(8);
const FLOAT_VIEW = new DataView(FLOAT_BUF);

/** Format a finite binary64 value with Python's ties-to-even fixed decimal rounding and sign bit. */
function tiesToEvenFixed(value: number, digits: number): string {
  const neg = value < 0 || Object.is(value, -0);
  if (value === 0) return (neg ? "-" : "") + (digits > 0 ? `0.${"0".repeat(digits)}` : "0");
  const size = Math.abs(value);
  if (!Number.isFinite(size)) return (neg ? "-" : "") + String(size);
  FLOAT_VIEW.setFloat64(0, size, false);
  const bits = FLOAT_VIEW.getBigUint64(0, false);
  const rawExp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  const mantissa = rawExp === 0 ? frac : (1n << 52n) | frac;
  const exp = rawExp === 0 ? -1074 : rawExp - 1023 - 52;
  const scale = 10n ** BigInt(digits);
  let q: bigint;
  if (exp >= 0) {
    q = mantissa * scale * (1n << BigInt(exp));
  } else {
    const num = mantissa * scale;
    const den = 1n << BigInt(-exp);
    q = num / den;
    const r = num % den;
    const twiceR = r << 1n;
    if (twiceR > den || (twiceR === den && (q & 1n) === 1n)) q += 1n;
  }
  const digitsText = q.toString();
  const body =
    digits === 0
      ? digitsText
      : digitsText.length <= digits
        ? `0.${"0".repeat(digits - digitsText.length)}${digitsText}`
        : `${digitsText.slice(0, -digits)}.${digitsText.slice(-digits)}`;
  return (neg ? "-" : "") + body;
}

/** Python's `:g` formatting for positive budget amounts. */
function formatGeneral(value: number): string {
  if (value === 0) return "0";
  const [mantissa = "", power = ""] = value.toExponential(5).split("e");
  const exponent = Number(power);
  const digits = mantissa.replace(".", "").replace(TRAILING_ZEROES, "");
  if (exponent < -4 || exponent >= 6) {
    const body = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    const suffix = String(Math.abs(exponent)).padStart(2, "0");
    return `${body}e${exponent < 0 ? "-" : "+"}${suffix}`;
  }
  if (exponent < 0) return `0.${"0".repeat(-exponent - 1)}${digits}`;
  if (digits.length <= exponent + 1) return digits + "0".repeat(exponent + 1 - digits.length);
  return `${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
}

function groupRows(
  name: string,
  pool: YamlMap,
  group: YamlMap | undefined,
  now: number,
  assets: YamlMap,
): string[] {
  const label = pyGroupLabel(group?.get("name"));
  const title = group === undefined || group.size === 0 ? name : name + "/" + shown(label);
  const projections = historyProjections(pool, group, { ms: now, offsetMinutes: 0 }, assets);
  if (projections.length === 0) return [title + ": projection unavailable"];
  const seen = new Set<string>();
  const rows: string[] = [];
  for (const { label: window, resetText, value, budgetUsd } of projections.sort((a, b) =>
    a.label === b.label ? a.reset - b.reset || a.value - b.value : a.label < b.label ? -1 : 1,
  )) {
    if (typeof resetText !== "string") continue;
    const stamp = flagStamp(resetText);
    const key = JSON.stringify([window, Date.parse(stamp), value]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (budgetUsd !== undefined) {
      const spend = (value / 100) * budgetUsd;
      rows.push(
        `${title}: $${tiesToEvenFixed(spend, 2)} projected of $${formatGeneral(budgetUsd)} budget by ${stamp} (${window})`,
      );
    } else {
      rows.push(`${title}: ${tiesToEvenFixed(value, 1)}% projected by ${stamp} (${window})`);
    }
  }
  return rows.length > 0 ? rows : [title + ": projection unavailable"];
}

export function pacingHistory(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  const flags = parseFlags(PACING, argv);
  const locale = env.env ?? {};
  utf8Io(locale);
  const { assets } = historyAssets(env.cwd, env.assetsPath, locale, undefined, true, true);
  checkModels(preference(assets, "models"));
  const stamp = text(flags, "--now");
  const now = flags.has("--now") ? Date.parse(flagStamp(stamp)) : Date.now();
  const mode = preference(assets, "quota.pacing");
  const pools = objectList(assets.get("providers"))
    .flatMap((pool) => {
      const name = pool.get("id");
      return typeof name === "string" ? [{ pool, name }] : [];
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name === b.name ? 0 : 1));
  const entries = new Set<string>();
  for (const { pool, name } of pools) {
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
