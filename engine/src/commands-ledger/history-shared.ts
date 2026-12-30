import { strip } from "../core/yaml.ts";
import type { Row } from "../host/ledger.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow } from "./types.ts";

export { strip };

const RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}\Z`);
const PROVIDER_ID = pythonRegex(String.raw`^[a-zA-Z0-9][a-zA-Z0-9._-]*\Z`);
const STANDARD_TIERS = new Set(["default", "standard", "auto"]);

export function needsTierActionCheck(row: Row): boolean {
  const thread = row.tier_thread;
  const tier = row.service_tier;
  if (typeof thread !== "string" || !RUN_ID.test(thread)) return false;
  if (typeof tier !== "string" || tier.trim() === "") return false;
  if (STANDARD_TIERS.has(tier.trim().toLowerCase())) return false;
  const provider = row.provider;
  const hasProvider = typeof provider === "string" && PROVIDER_ID.test(provider);
  return hasProvider || row.source === "codex" || row.source === "claude";
}

/** Ignore runtime evidence only when it cannot produce a history advisory. */
export function requireQuietRuntime(row: Row): void {
  if (row.event !== "runtime-evidence") return;
  for (const key of ["id", "kind", "version", "target", "evidence"]) {
    const value = row[key];
    if (typeof value !== "string" || strip(value) === "") return;
  }
  const seconds = row.seconds;
  const duration =
    typeof seconds === "object" && seconds !== null && "\0float" in seconds
      ? seconds["\0float"]
      : seconds;
  const { kind } = row;
  if (
    kind === "upgrade-failed" ||
    kind === "slice-missed" ||
    kind === "target-missing" ||
    kind === "npm-need" ||
    ((kind === "compiler-gap" || kind === "primary-outage") && typeof row.since === "string") ||
    (kind === "native-build" && typeof duration === "number" && duration > 30)
  )
    deferNow("runtime evidence needs Python");
}

/** Is the binary64 value exactly halfway below the six-digit significand JavaScript chose? */
function halfway(value: number, digits: number, exponent: number): boolean {
  const midpoint = digits * 10 - 5;
  const power = exponent - 6;
  if (power >= 0) return value === midpoint * 10 ** power;
  // A decimal fraction can be binary-exact only after every factor of five cancels.
  const fives = 5 ** -power;
  return midpoint % fives === 0 && value === midpoint / fives / 2 ** -power;
}

const TRAILING_ZEROES = pythonRegex(String.raw`\.?0+\Z`);
const trim = (part: string): string => part.replace(TRAILING_ZEROES, "");

/** Python's ".6g" uses ties to even; toExponential rounds halfway cases up. */
export function formatGeneral(value: number): string {
  if (value === 0) return "0";
  const [mantissa = "", power = ""] = value.toExponential(5).split("e");
  const exponent = Number(power);
  let digits = Number(mantissa.replace(".", ""));
  if (digits % 2 === 1 && halfway(value, digits, exponent)) digits--;
  const six = String(digits);
  if (exponent < -4 || exponent >= 6) {
    const suffix = String(Math.abs(exponent)).padStart(2, "0");
    return `${trim(`${six.slice(0, 1)}.${six.slice(1)}`)}e${exponent < 0 ? "-" : "+"}${suffix}`;
  }
  if (exponent < 0) return trim(`0.${"0".repeat(-exponent - 1)}${six}`);
  if (exponent === 5) return six;
  return trim(`${six.slice(0, exponent + 1)}.${six.slice(exponent + 1)}`);
}

/** Python divides the exact integer sum by the count, rounding the quotient once. */
export function integerMean(values: readonly number[]): number {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (Number.isSafeInteger(total)) return total / values.length;
  const numerator = values.reduce((sum, value) => sum + BigInt(value), 0n);
  const denominator = BigInt(values.length);
  const shift = 53 + denominator.toString(2).length - numerator.toString(2).length;
  const dividend = shift < 0 ? numerator : numerator << BigInt(shift);
  const divisor = shift < 0 ? denominator << BigInt(-shift) : denominator;
  // Use 53 bits for a normal binary64 significand, including its leading bit.
  const wide = dividend / divisor >= 2n ** 53n;
  const scale = wide ? divisor * 2n : divisor;
  let whole = dividend / scale;
  const twice = (dividend % scale) * 2n;
  if (twice > scale || (twice === scale && whole % 2n === 1n)) whole++;
  return Number(whole) * 2 ** (Number(wide) - shift);
}

export { pyRepr as stringRepr } from "../core/entry.ts";
export const MODEL = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}\Z`);
export const ODD_WINDOW = pythonRegex(
  String.raw`context_window(?!["']?[ \t]*:[ \t]*[0-9]+[ \t]*(?:[,}\]#\r\n]|\Z))`,
);

// Python orders strings by Unicode code point, including supplementary characters.
export function compareCodePoints(a: string, b: string): number {
  let index = 0;
  while (index < a.length && index < b.length) {
    const left = a.codePointAt(index) ?? 0;
    const right = b.codePointAt(index) ?? 0;
    if (left !== right) return left - right;
    index += left > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}
