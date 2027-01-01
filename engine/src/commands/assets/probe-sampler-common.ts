import { readFileSync } from "node:fs";
import { homedir } from "node:os";

import { pyRepr } from "../../core/policy-text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { inUtcRange, probeMillis, probeTime } from "./probe-clock.ts";
import type { Env, ProbeSampleOutcome, ProbeSamplerContext } from "./probe-live-args.ts";
import type { ProbeNow, ProbeRecord } from "./probe-sample-helpers.ts";
export { asciiDigits, strip } from "../../core/yaml.ts";
export type { ProbeNow, ProbeRecord, Env, ProbeSamplerContext, ProbeSampleOutcome };

export type ProbeConfig = Readonly<Record<string, unknown>>;
export type UsageWindow = { used_percent: number; window: string; resets_at: string | null };

export const isRecord = (v: unknown): v is ProbeConfig =>
  v !== null && typeof v === "object" && !Array.isArray(v);

export const isList = (v: unknown): v is readonly unknown[] => Array.isArray(v);
export const truthy = (v: unknown): boolean =>
  isRecord(v) || Array.isArray(v) ? Object.keys(v).length > 0 : Boolean(v);

export function unverified(reason: string): ProbeSampleOutcome {
  return { ok: false, error: `unverified (${reason})` };
}

export function resetSample(): ProbeRecord {
  return { used_percent: 0, window: "reset", resets_at: null };
}
export const utcSeconds = (ms: number): string =>
  `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}+00:00`;

const TRAILING_SLASHES = pythonRegex(String.raw`/+\Z`);

// NaN distinguishes a valid datetime that overflows in UTC from an unparseable value.
export const utcEpoch = (ms: number): number =>
  ms >= -62_135_596_800_000 && ms < 253_402_300_800_000 ? ms : NaN;

export function sampleTime(value: unknown, now: ProbeNow): number | undefined {
  const stamp = probeTime(value, now.offsetMinutes);
  if (!stamp) return undefined;
  if (!inUtcRange(stamp.micros)) return NaN;
  return probeMillis(stamp.micros);
}

function roundPercent(p: number): number {
  // toFixed rounds exact binary ties away from zero. For one decimal, only .25 and .75 are ties.
  const abs = Math.abs(p);
  if (abs % 1 === 0.25) return Math.sign(p) * (Math.floor(abs) + 0.2);
  return Number(p.toFixed(1)) || 0;
}

export function usageSample(active: UsageWindow[], at: number): ProbeRecord {
  const observed_at = utcSeconds(at);
  const windows: ProbeRecord[] = [];
  let summary: UsageWindow | undefined;
  for (const w of active) {
    const used_percent = roundPercent(w.used_percent);
    windows.push({ used_percent, window: w.window, resets_at: w.resets_at, observed_at });
    if (
      summary === undefined ||
      used_percent > summary.used_percent ||
      (used_percent === summary.used_percent && (w.resets_at ?? "") > (summary.resets_at ?? ""))
    )
      summary = { used_percent, window: w.window, resets_at: w.resets_at };
  }
  return Object.assign({}, summary ?? {}, { observed_at, windows });
}

export function expandHome(path: string, env: Env): string {
  if (!path.startsWith("~")) return path;
  const parts = path.split("/");
  const user = parts[0]?.slice(1) ?? "";
  let home = env.HOME ?? homedir();
  if (user) {
    try {
      home =
        readFileSync("/etc/passwd", "utf8")
          .split("\n")
          .find((line) => line.startsWith(`${user}:`))
          ?.split(":")[5] ?? "";
    } catch {
      return path;
    }
    if (!home) return path;
  }
  return [home.replace(TRAILING_SLASHES, ""), ...parts.slice(1)].join("/") || "/";
}

export function pyText(value: unknown, repr = false): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "string") return repr ? pyRepr(value) : value;
  if (isList(value)) return `[${value.map((item) => pyText(item, true)).join(", ")}]`;
  if (isRecord(value))
    return `{${Object.entries(value)
      .map(([k, v]) => `${pyRepr(k)}: ${pyText(v, true)}`)
      .join(", ")}}`;
  return typeof value === "number" ? String(value) : "";
}

export const textOr = (value: unknown, fallback = ""): string =>
  truthy(value) ? pyText(value) : fallback;

export function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
