import { lstatSync } from "node:fs";

import { skillVersion } from "../commands/ops/usage-store.ts";
import { older, version } from "../commands/review/round-policy.ts";
import { expandUser, pyJoin, pyNormpath } from "../commands/shared/paths.ts";
import { interpreted, pyPrintable } from "../host/text.ts";
import { pythonRegex } from "../parity/regex.ts";
import { casefold } from "../plan-catalog/states.ts";
import { parseInstant } from "../supervision/text.ts";
import { isAscii, isPrintable, isProviderModelEffort, pyStrip, serviceTiers } from "./pycompat.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

export { isAscii, serviceTiers };

const efforts = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];
const DATE_ONLY = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const UNICODE_SPACE = pythonRegex(String.raw`\s`, "u");

/** Receipt `ts` in epoch microseconds, matching Python `core._ts(row)`. */
export function receiptMicros(value: unknown): number {
  const raw =
    typeof value === "string"
      ? value
      : typeof value === "number" && Number.isInteger(value)
        ? String(value)
        : undefined;
  if (raw === undefined || !isAscii(raw)) return deferNow("timestamp form");
  if (raw.includes("Z") && !raw.endsWith("Z")) return deferNow("timestamp form");
  const parsed = parseInstant(raw);
  if (parsed === undefined) return deferNow("timestamp form");
  const year = Number(parsed.iso.slice(0, 4));
  if (!Number.isInteger(year) || year < 1) return deferNow("timestamp out of range");
  return parsed.micros;
}

function localMicros(utcMicros: number): number {
  const ms = Math.floor(utcMicros / 1000);
  const micro = utcMicros - ms * 1000;
  const utc = new Date(ms);
  const [y, m, d] = [utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate()];
  const [h, min, s] = [utc.getUTCHours(), utc.getUTCMinutes(), utc.getUTCSeconds()];
  if (y < 1) return deferNow("timestamp out of range");
  const probe = new Date(0);
  probe.setFullYear(y, m, d);
  probe.setHours(h, min, s, 0);
  const valid =
    probe.getFullYear() === y &&
    probe.getMonth() === m &&
    probe.getDate() === d &&
    probe.getHours() === h &&
    probe.getMinutes() === min &&
    probe.getSeconds() === s;
  if (!valid) return deferNow("timestamp out of range");
  const offset = probe.getTimezoneOffset();
  const before = new Date(probe.getTime() - 3_600_000).getTimezoneOffset();
  const after = new Date(probe.getTime() + 3_600_000).getTimezoneOffset();
  if (offset !== before || offset !== after) return deferNow("timestamp form");
  return probe.getTime() * 1000 + micro;
}

/** `--now` flag in epoch microseconds, matching Python `core.get_now(value)`. */
export function parseNowFlag(value: string, env: DispatchEnv): number {
  if (value === "") return Date.now() * 1000;
  if (!isAscii(value)) return deferNow("timestamp form");
  const stripped = pyStrip(value);
  if (stripped === "") return Date.now() * 1000;
  const text = stripped.endsWith("Z") ? stripped.slice(0, -1) + "+00:00" : stripped;
  const parsed = parseInstant(DATE_ONLY.test(text) ? `${text}T23:59:59` : text);
  if (parsed === undefined) return deferNow("timestamp form");
  const year = Number(parsed.iso.slice(0, 4));
  if (!Number.isInteger(year) || year < 1) return deferNow("timestamp out of range");
  if (parsed.offset) return parsed.micros;
  if (env.env === undefined || env.env.TZ !== process.env.TZ) return deferNow("timestamp form");
  return localMicros(parsed.micros);
}

/** `core._parse_pme(value, allow_slash=True)` with safe BMP non-ASCII support. */
export function isRung(value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (isAscii(value)) return isProviderModelEffort(value);
  if (!pyPrintable(value) || value.includes(";")) return false;
  const text = value.trim();
  const at = text.lastIndexOf("@");
  if (at < 0) return false;
  const pair = text.slice(0, at).trim();
  const effort = text.slice(at + 1).trim();
  if (!isAscii(effort)) return false;
  const colon = pair.indexOf(":");
  const slash = pair.indexOf("/");
  const cut = colon >= 0 ? colon : slash;
  if (cut < 0) return false;
  const provider = pair.slice(0, cut).trim();
  const model = pair.slice(cut + 1).trim();
  return (
    provider !== "" &&
    model !== "" &&
    !UNICODE_SPACE.test(provider) &&
    efforts.includes(effort.toLowerCase())
  );
}

/** True when `--ref` is blank or unprintable; defers outside the safe BMP subset. */
export function refBlankOrUnprintable(ref: string): boolean {
  if (isAscii(ref)) return pyStrip(ref) === "" || !isPrintable(ref);
  if (!pyPrintable(ref)) return true;
  return ref.split(UNICODE_SPACE).every((part) => part === "");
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
      if (lstatSync(prefix, { throwIfNoEntry: false })?.isSymbolicLink() === true) return true;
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
