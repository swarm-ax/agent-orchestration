import { closeSync, lstatSync, openSync, readSync, statSync } from "node:fs";

import { skillVersion } from "../commands/ops/usage-store.ts";
import { older, version } from "../commands/review/round-policy.ts";
import { expandUser, pyJoin, pyNormpath } from "../commands/shared/paths.ts";
import { interpreted, pyPrintable } from "../host/text.ts";
import { pythonRegex } from "../parity/regex.ts";
import { casefold } from "../plan-catalog/states.ts";
import { isAscii, isPrintable, isProviderModelEffort, pyStrip, serviceTiers } from "./pycompat.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

export { isAscii, serviceTiers };

const efforts = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];
const DATE_ONLY = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const ASCII_SPACE = pythonRegex(String.raw`\s`);
const IANA_TZ = pythonRegex(String.raw`^[A-Za-z0-9_+.-]+(?:/[A-Za-z0-9_+.-]+)*\Z`);
const ISO_STAMP = pythonRegex(
  String.raw`^(?:([0-9]{4})(-?)([0-9]{2})\2([0-9]{2})|([0-9]{4})(-?)W([0-9]{2})\6([1-7]))(?:[^0-9]([0-9]{2})(?:(:?)([0-9]{2})(?:\10([0-9]{2})(?:([.,])([0-9]*))?)?)?\s?(Z|([+-])([0-9]{2})(?:(:?)([0-9]{2})(?:\18([0-9]{2})(?:([.,])([0-9]*))?)?)?)?)?\Z`,
);
const DAY_MS = 86_400_000;

type ParsedBigInt = { micros: bigint; offset: boolean };

const num = (match: RegExpExecArray, index: number): number => Number(match[index] ?? 0);
const frac = (match: RegExpExecArray, index: number): number =>
  Number((match[index] ?? "").slice(0, 6).padEnd(6, "0"));

function isoWeekStartMs(year: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, 0, 4);
  date.setUTCHours(0, 0, 0, 0);
  return date.getTime() - ((date.getUTCDay() + 6) % 7) * DAY_MS;
}

function parseIsoDate(match: RegExpExecArray): Date | undefined {
  const date = new Date(0);
  if (match[1] !== undefined) {
    const [year, month, day] = [num(match, 1), num(match, 3), num(match, 4)];
    if (year < 1) return undefined;
    date.setUTCFullYear(year, month - 1, day);
    return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : undefined;
  }
  const [wy, week, wd] = [num(match, 5), num(match, 7), num(match, 8)];
  if (wy < 1 || week < 1 || week > 53) return undefined;
  const target = isoWeekStartMs(wy) + ((week - 1) * 7 + (wd - 1)) * DAY_MS;
  if (week === 53 && target >= isoWeekStartMs(wy + 1)) return undefined;
  date.setTime(target);
  const year = date.getUTCFullYear();
  return year >= 1 && year <= 9999 ? date : undefined;
}

function parseOffsetMicros(match: RegExpExecArray): bigint | undefined {
  const offSec = (num(match, 17) * 60 + num(match, 19)) * 60 + num(match, 20);
  if (offSec >= 86_400) return undefined;
  // CPython's `fromisoformat` treats sub-second offsets as UTC when hh:mm:ss is all zero.
  if (offSec === 0) return 0n;
  const sign = match[16] === "-" ? -1n : 1n;
  return sign * (BigInt(offSec) * 1_000_000n + BigInt(frac(match, 22)));
}

function parseIsoBigInt(value: string): ParsedBigInt | "trailing" | undefined {
  const match = ISO_STAMP.exec(value);
  if (match === null) return undefined;
  const trailingTime =
    match[13] !== undefined &&
    match[14] === "" &&
    (match[15] === undefined || value[value.length - match[15].length - 1] !== match[13]);
  if (trailingTime || (match[21] !== undefined && match[22] === "")) return "trailing";
  const date = parseIsoDate(match);
  if (date === undefined) return undefined;
  const [hour, minute, second, micro] = [
    num(match, 9),
    num(match, 11),
    num(match, 12),
    frac(match, 14),
  ];
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  date.setUTCHours(hour, minute, second, 0);
  const offMicros = date.getUTCFullYear() <= 9999 ? parseOffsetMicros(match) : undefined;
  if (offMicros === undefined) return undefined;
  return {
    micros: BigInt(date.getTime()) * 1000n + BigInt(micro) - offMicros,
    offset: match[15] !== undefined,
  };
}

/** Receipt `ts` in exact epoch microseconds, or `undefined` when Python rejects it as invalid. */
export function receiptMicros(value: unknown): bigint | undefined {
  const raw =
    typeof value === "string"
      ? value
      : typeof value === "number" && Number.isInteger(value)
        ? String(value)
        : undefined;
  if (raw === undefined || !isAscii(raw)) return deferNow("timestamp form");
  if (raw.includes("Z") && !raw.endsWith("Z")) return deferNow("timestamp form");
  const parsed = parseIsoBigInt(raw);
  if (parsed === "trailing") return undefined;
  if (parsed === undefined) return deferNow("timestamp form");
  return parsed.micros;
}

function isTzif(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const header = Buffer.allocUnsafe(4);
    return (
      readSync(fd, header, 0, 4, 0) === 4 &&
      header[0] === 0x54 &&
      header[1] === 0x5a &&
      header[2] === 0x69 &&
      header[3] === 0x66
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isValidZone(tz: string): boolean {
  if (tz === "UTC" || tz === "Etc/UTC" || tz === "GMT") return true;
  if (tz.startsWith("+") || tz.startsWith("-") || !IANA_TZ.test(tz)) return false;
  if (tz.split("/").some((part) => part === "." || part === "..")) return false;
  const path = `/usr/share/zoneinfo/${tz}`;
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true && isTzif(path);
}

function currentOffsetMicros(env: DispatchEnv): bigint {
  if (env.env === undefined || env.env.TZ !== process.env.TZ) return deferNow("timestamp form");
  if (env.env.TZDIR !== undefined && env.env.TZDIR !== "") return deferNow("timestamp form");
  const tz = env.env.TZ;
  if (tz !== undefined && tz !== "" && !isValidZone(tz)) return deferNow("timestamp form");
  return -BigInt(new Date().getTimezoneOffset()) * 60_000_000n;
}

/** `--now` flag in exact epoch microseconds, matching Python `core.get_now(value)`. */
export function parseNowFlag(value: string, env: DispatchEnv): bigint {
  if (value === "") return BigInt(Date.now()) * 1000n;
  if (!isAscii(value)) return deferNow("timestamp form");
  const stripped = pyStrip(value);
  if (stripped === "") return BigInt(Date.now()) * 1000n;
  const text = stripped.endsWith("Z") ? stripped.slice(0, -1) + "+00:00" : stripped;
  const parsed = parseIsoBigInt(DATE_ONLY.test(text) ? `${text}T23:59:59` : text);
  if (parsed === undefined || parsed === "trailing") return deferNow("timestamp form");
  return parsed.offset ? parsed.micros : parsed.micros - currentOffsetMicros(env);
}

/** `core._parse_pme(value, allow_slash=True)`; defers non-ASCII cases Python would reject. */
export function isRung(value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (isAscii(value)) return isProviderModelEffort(value);
  if (!pyPrintable(value) || value.includes(";")) return deferNow("non-ASCII rung");
  const text = pyStrip(value);
  const at = text.lastIndexOf("@");
  if (at < 0) return deferNow("non-ASCII rung");
  const pair = pyStrip(text.slice(0, at));
  const effort = pyStrip(text.slice(at + 1));
  const cut = pair.includes(":") ? pair.indexOf(":") : pair.indexOf("/");
  if (cut < 0 || !isAscii(effort)) return deferNow("non-ASCII rung");
  const provider = pyStrip(pair.slice(0, cut));
  const model = pyStrip(pair.slice(cut + 1));
  const ok =
    provider !== "" &&
    model !== "" &&
    !ASCII_SPACE.test(provider) &&
    efforts.includes(effort.toLowerCase());
  return ok ? true : deferNow("non-ASCII rung");
}

/** True when `--ref` is blank or unprintable; defers non-ASCII cases Python would reject. */
export function refBlankOrUnprintable(ref: string): boolean {
  if (isAscii(ref)) return pyStrip(ref) === "" || !isPrintable(ref);
  if (!pyPrintable(ref) || pyStrip(ref) === "") return deferNow("non-ASCII ref");
  return false;
}

function symlinkBeforeDotDot(cwd: string, path: string): boolean {
  const joined = pyJoin(cwd, path);
  const abs = joined.startsWith("/");
  const stack: string[] = [];
  for (const part of joined.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") {
      stack.push(part);
      continue;
    }
    if (stack.length > 0) {
      const prefix = (abs ? "/" : "") + stack.join("/");
      try {
        if (lstatSync(prefix, { throwIfNoEntry: false })?.isSymbolicLink() === true) return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") return true;
      }
      stack.pop();
    }
  }
  return false;
}

/** Expands `~` and normalizes lexical `.`/`..` when no symlink precedes `..`. */
export function literalPath(cwd: string, path: string, home?: string): string {
  if (path === "" || path.endsWith("/")) return deferNow("path form");
  const expanded = expandUser(path, home);
  if (expanded === undefined || symlinkBeforeDotDot(cwd, expanded)) return deferNow("path form");
  return pyNormpath(pyJoin(cwd, expanded));
}

/** Defers unless a declared `Skill-version` is a valid `>=X.Y.Z` satisfied by this install. */
export function checkSkillVersion(declared: string | undefined): void {
  if (declared === undefined) return;
  const minimum = declared.startsWith(">=") ? version(declared.slice(2)) : undefined;
  const installed = version(skillVersion());
  if (minimum === undefined || installed === undefined || older(installed, minimum))
    deferNow("repository policy needs Python");
}

/** Case-folded provider key matching Python across ASCII and safe Latin-1 IDs. */
export function providerIdKey(id: string): string {
  return casefold(isAscii(id) ? id : interpreted(id));
}
