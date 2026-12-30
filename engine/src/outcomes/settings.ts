// `calibration_settings` of orch_calibration.py: the `selection.*` preferences of a calibration.
import { isPrintableText } from "../commands/landing/forge/forge-text.ts";
import { isWholeDecimal, preference } from "../core/assets.ts";
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";

export type Settings = {
  /** `null` when no preference names one and measured cost is on. */
  mode: string | null;
  prior: number;
  halfLife: number;
  scale: number;
  maxPoints: number;
  margin: number;
  totalCap: number;
  coverage: number;
  crossCost: string;
  surcharge: number;
  exclude: readonly string[];
  minItems: number;
  unreviewedOkWeight: number;
};

type Valid = (value: YamlValue | undefined) => boolean;

const oneOf =
  (...choices: string[]): Valid =>
  (value) =>
    typeof value === "string" && choices.includes(value);
const between =
  (low: number, high: number): Valid =>
  (value) =>
    typeof value === "number" && low <= value && value <= high;
const positive: Valid = (value) => typeof value === "number" && value > 0 && value < Infinity;
const selectors: Valid = (value) =>
  Array.isArray(value) &&
  value.every((item) => typeof item === "string" && strip(item) !== "" && isPrintableText(item));

/** The selectors of `calibration_exclude`; none when the value is not a list of them. */
const named = (value: YamlValue | undefined): string[] =>
  selectors(value)
    ? (value as YamlValue[]).flatMap((item) => (typeof item === "string" ? [item] : []))
    : [];

export function calibrationSettings(assets: YamlMap): Settings {
  const read = <T>(key: string, fallback: T, valid: Valid, instead?: YamlValue): T => {
    const own = preference(assets, key) ?? instead;
    return valid(own) ? (own as T) : fallback;
  };
  const measuredOff = preference(assets, "select.measured_cost.enabled") === false;
  const window = preference(assets, "select.measured_cost.window_days");
  const tie = preference(assets, "select.tie_margin");
  const measured = preference(assets, "select.measured_cost");
  const minimum = preference(assets, "select.measured_cost.min_items");
  const validMinimum =
    typeof minimum === "number" &&
    Number.isInteger(minimum) &&
    minimum > 0 &&
    minimum <= 2 ** 31 - 1 &&
    measured instanceof Map &&
    !isWholeDecimal(measured, "min_items");
  const modes = oneOf("off", "advisory", "auto", "on");
  return {
    mode: read<string | null>(
      "selection.calibration",
      "advisory",
      modes,
      measuredOff ? "off" : undefined,
    ),
    prior: read("selection.calibration_prior_weight", 10, positive),
    halfLife: read("selection.calibration_half_life_days", 30, positive, window),
    scale: read("selection.calibration_scale_per_pct", 0.2, positive),
    maxPoints: read("selection.calibration_max_points", 5, between(0, 15)),
    margin: read("selection.tie_margin", 1, between(0, 5), tie),
    totalCap: read("selection.total_max_points", 7, between(0, 20)),
    coverage: read("selection.min_coverage", 0.6, between(0, 1)),
    crossCost: read(
      "selection.calibration_cross_cost",
      "surcharge",
      oneOf("surcharge", "never", "free"),
    ),
    surcharge: read("selection.calibration_emergency_surcharge", 2, between(0, 5)),
    exclude: named(preference(assets, "selection.calibration_exclude")),
    minItems: validMinimum ? minimum : 5,
    unreviewedOkWeight: read("selection.calibration_unreviewed_ok_weight", 0.5, between(0, 1)),
  };
}
