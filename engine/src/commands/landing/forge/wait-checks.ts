// `orch_landing_base.wait_checks_config()`: the --wait-checks backoff base, its ceiling and the
// budget, each read from the environment with Python's `float()` and clamped to its bounds.
import { isAscii } from "../../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import { decimalDigits } from "./unicode-decimal.ts";

type Env = Readonly<Record<string, string | undefined>>;

// `float()`'s text: ASCII spaces around a signed decimal (digits with single `_` between them), or
// inf, infinity or nan in any case.
const NON_ASCII_SPACE = pythonRegex(String.raw`(?![\x00-\x7f])\s`, "g");
const SPACE = String.raw`[ \t\n\x0b\x0c\r]*`;
const DIGITS = String.raw`[0-9](?:_?[0-9])*`;
const DECIMAL = pythonRegex(
  String.raw`^${SPACE}([+-]?(?:(?:${DIGITS})?\.${DIGITS}|${DIGITS}\.?)(?:[eE][+-]?${DIGITS})?)${SPACE}$`,
);
const SPECIAL = pythonRegex(String.raw`^${SPACE}([+-]?)(inf|infinity|nan)${SPACE}$`, "i");

/** `float(text)`, or undefined where it raises `ValueError`. */
function pyFloat(raw: string): number | undefined {
  // float() also reads other scripts' digits and Unicode spaces.
  const text = decimalDigits(raw).replace(NON_ASCII_SPACE, " ");
  if (!isAscii(text)) return undefined;
  const special = SPECIAL.exec(text);
  if (special !== null)
    return special[2]?.toLowerCase() === "nan"
      ? Number.NaN
      : (special[1] === "-" ? -1 : 1) * Infinity;
  const decimal = DECIMAL.exec(text)?.[1];
  return decimal === undefined ? undefined : Number(decimal.replaceAll("_", ""));
}

/** `_float(name, default, low, high)`: a value that does not parse is the default, unclamped. */
function setting(env: Env, name: string, fallback: number, low: number, high: number): number {
  const text = env[name];
  const value = text === undefined ? fallback : pyFloat(text);
  if (value === undefined) return fallback;
  // `max(low, min(high, value))`: each keeps its first argument unless the second is strictly
  // beyond it, so NaN gives `high`.
  const capped = value < high ? value : high;
  return capped > low ? capped : low;
}

/** `(base_seconds, max_seconds, budget_seconds)`. */
export function waitChecksConfig(env: Env): [number, number, number] {
  const base = setting(env, "AO_WAIT_CHECKS_BASE_SECONDS", 5, 0.005, 60);
  const ceiling = setting(env, "AO_WAIT_CHECKS_MAX_SECONDS", 30, base, 120);
  return [base, ceiling, setting(env, "AO_WAIT_CHECKS_BUDGET_SECONDS", 600, 0.01, 3600)];
}
