import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { callerIso, callerOffset, offsetText } from "../shared/caller-zone.ts";
import { deferNow } from "../shared/result.ts";

const DATE_ONLY = pythonRegex(String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})\Z`);
const ISO_TIME = pythonRegex(
  String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{3}|[0-9]{6}))?)?(?:([+-])([0-9]{2}):([0-9]{2}))?\Z`,
);

const pad2 = (n: number): string => String(n).padStart(2, "0");

function validDateTime(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number,
): boolean {
  if (y < 1000 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  if (h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59) return false;
  const check = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return (
    check.getUTCFullYear() === y &&
    check.getUTCMonth() + 1 === mo &&
    check.getUTCDate() === d &&
    check.getUTCHours() === h &&
    check.getUTCMinutes() === mi &&
    check.getUTCSeconds() === s
  );
}

function resolveNowOffset(
  m: RegExpExecArray,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (m[8] !== undefined && m[9] !== undefined && m[10] !== undefined) {
    const [oh, om] = [Number(m[9]), Number(m[10])];
    if (oh > 23 || om > 59) deferNow("--now has invalid offset");
    const sign = oh === 0 && om === 0 ? "+" : m[8];
    return `${sign}${m[9]}:${m[10]}`;
  }
  if (m[8] === undefined && m[9] === undefined && m[10] === undefined) {
    return offsetText(callerOffset(env, new Date()));
  }
  deferNow("--now needs the oracle");
}

export function formatStatusNow(
  rawNow: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const trimmed = rawNow === undefined ? "" : strip(rawNow);
  if (trimmed === "") return callerIso(env, new Date());
  const text = trimmed.endsWith("Z") ? `${trimmed.slice(0, -1)}+00:00` : trimmed;
  const dateOnly = DATE_ONLY.exec(text);
  if (dateOnly !== null) {
    const [y, mo, d] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    if (!validDateTime(y, mo, d, 23, 59, 59)) deferNow("--now is not a valid date");
    const offset = offsetText(callerOffset(env, new Date()));
    return `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T23:59:59${offset}`;
  }
  const m = ISO_TIME.exec(text);
  if (m === null) deferNow("--now needs the oracle");
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6] ?? "0")];
  if (!validDateTime(y, mo, d, h, mi, s)) deferNow("--now is not a valid time");
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${pad2(s)}${resolveNowOffset(m, env)}`;
}
