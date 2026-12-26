import { readFileSync } from "node:fs";
import { homedir } from "node:os";

import { pyRepr } from "../../core/policy-text.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import type { Env, ProbeSampleOutcome, ProbeSamplerContext } from "./probe-live-args.ts";
import type { ProbeNow, ProbeRecord } from "./probe-sample-helpers.ts";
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

// Python's datetime.fromisoformat also accepts compact dates, arbitrary separators and fractions.
const DATE = pythonRegex(String.raw`^(\d{4})(-?)(\d{2})\2(\d{2})(.*)\Z`, "s");
const CLOCK = pythonRegex(
  String.raw`^.(\d{2})(?:(:?)(\d{2})(?:\2(\d{2}))?)?(?:[.,](\d+))?(Z|[+-].+)?\Z`,
  "s",
);
const TRAILING_SLASHES = pythonRegex(String.raw`/+\Z`);
const OFFSET = pythonRegex(
  String.raw`^([+-])(\d{2})(?:(:?)(\d{2})(?:\3(\d{2}))?)?(?:[.,](\d+))?\Z`,
);

function offsetSeconds(zone: string | undefined, now: ProbeNow): number {
  if (zone === undefined) return now.offsetMinutes * 60;
  if (zone === "Z") return 0;
  const m = OFFSET.exec(zone);
  if (!m) return NaN;
  const base = Number(m[2]) * 3600 + Number(m[4] ?? 0) * 60 + Number(m[5] ?? 0);
  if (base === 0) return 0;
  return (m[1] === "-" ? -1 : 1) * (base + Number(`0.${m[6]?.slice(0, 6) ?? "0"}`));
}

// NaN distinguishes a valid datetime that overflows in UTC from an unparseable value.
export const utcEpoch = (ms: number): number =>
  ms >= -62_135_596_800_000 && ms < 253_402_300_800_000 ? ms : NaN;

export function sampleTime(value: unknown, now: ProbeNow): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const date = DATE.exec(strip(String(value)));
  if (!date) return undefined;
  const [, year, dashed, month, day, tail = ""] = date;
  const clock = CLOCK.exec(tail || (dashed === "-" ? "T23:59:59" : "T00"));
  if (clock === null || year === "0000") return undefined;
  const h = Number(clock[1]);
  const minute = Number(clock[3] ?? 0);
  const s = Number(clock[4] ?? 0);
  const off = offsetSeconds(clock[6], now);
  if (h > 23 || minute > 59 || s > 59 || !(Math.abs(off) < 86_400)) return undefined;
  const at = new Date(0);
  at.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  if (at.getUTCMonth() !== Number(month) - 1 || at.getUTCDate() !== Number(day)) return undefined;
  at.setUTCHours(h, minute, s);
  return utcEpoch(at.getTime() + Number(`0.${clock[5]?.slice(0, 6) ?? "0"}`) * 1000 - off * 1000);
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
