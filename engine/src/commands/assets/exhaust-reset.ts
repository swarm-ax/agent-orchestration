// Reset parsing, capacity check, and N2-N4 guards for K5 `exhaust` (#618).
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { openThread } from "../../host/thread.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
import { deferNow } from "../shared/result.ts";

export { invalidateUnavailableDiscovery } from "../../host/discovery-invalidate.ts";
export { flagStamp, localStamp, openThread, resolve };
export type Now = { ts: string; ms: number; off: number };
export type ResetHit = { ts: string; ms: number; rel: boolean };

const re = (p: string, f?: string) => pythonRegex(p, f);
const Q_RE = re(
  String.raw`(?<![A-Za-z0-9])(?:usage[ _-]+limits?|weekly[ _-]+limits?|quotas?|rate[ _-]?limits?|\d+[ -]hour[ -]+limits?)(?![A-Za-z0-9])`,
  "i",
);
const CAP_RE = re(
  String.raw`^\s*(?:503|529)(?:\s+service\s+unavailable)?\s*\Z|\b(?:(?:http(?:/\d(?:\.\d)?)?|status|error)(?:[ _:-]*code)?[ _:=/-]*(?:503|529)|(?:503|529)[ _:=/-]*(?:http|status|error))\b|at capacity|overloaded|temporarily unavailable|service unavailable|high load`,
  "i",
);
const REL_RE = re(
  String.raw`(?:resets?|try again)\s+in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![A-Za-z])(?:[\s,]+(?:and\s+)?)?)+)`,
  "i",
);
const RP_RE = re(
  String.raw`(\d+)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![A-Za-z])`,
  "ig",
);
const TZ_RE = re(String.raw`\((UTC|GMT|[A-Za-z_][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)+)\)`);
const ISO_RE = re(
  String.raw`(\d{4}-\d{2}-\d{2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?)?`,
);
const WIN_ISO_RE = re(
  String.raw`^(\d{4})-?(\d{2})-?(\d{2})(?:.(\d{2})(?::?(\d{2})(?::?(\d{2}))?)?(?:[.,](\d+))?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2}(?:[.,]\d+)?)?)?)?)?\Z`,
);
const ZONE_OFF_RE = re(String.raw`^([+-])(\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d+))?)?)?\Z`);
export const INDIV_RE: RegExp = re(String.raw`individual quota`, "i");
const TOK_NON = re(String.raw`[^a-z0-9._/-]+`, "g");
const TOK_EDGE = re(String.raw`^[-./_]+|[-./_]+\Z`, "g");
const BAD_CTRL = re(String.raw`[^\x20-\x7e]`);
const BAD_TID = re(String.raw`[\s,|]|[^\x20-\x7e]`);
const UNI_DIG = re(String.raw`\p{Nd}`);
export const SPLIT_RE: RegExp = re(String.raw`\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]`, "g");
export const nk = (s: string): string => casefold(s).trim();
export const sigTok = (v: string): string =>
  nk(v).replace(TOK_NON, "-").replace(TOK_EDGE, "").slice(0, 160) || "unknown";
export const badTid = (s: string, lim: unknown): boolean =>
  s !== "" && (s.length > (typeof lim === "number" && lim > 0 ? lim : 200) || BAD_TID.test(s));
export const badModels = (a: YamlMap): boolean => {
  const m = preference(a, "models");
  if (m === undefined) return false;
  if (!(m instanceof Map) || m.size > +m.has("avoid")) return true;
  const v = m.get("avoid");
  return (
    v !== undefined &&
    (!Array.isArray(v) ||
      v.some((x) => typeof x !== "string" || x.trim() === "" || BAD_CTRL.test(x)))
  );
};
export const offMin = (raw: string): number => {
  if (raw === "Z") return 0;
  const c = raw.replace(":", "");
  const [hh, mm] = [+c.slice(1, 3), +c.slice(3, 5)];
  return hh > 23 || mm > 59
    ? deferNow("invalid offset")
    : (c.startsWith("-") ? -1 : 1) * (hh * 60 + mm);
};
const pad = (n: number): string => String(n).padStart(2, "0");
export function fmtOff(ms: number, off: number): string {
  const wall = new Date(Math.round((ms + off * 60_000) * 1000) / 1000);
  const year = wall.getUTCFullYear();
  if (!Number.isFinite(year) || year < 1 || year > 9999) deferNow("reset out of range");
  const seconds = Math.round(Math.abs(off) * 60);
  const suffix = seconds % 60 === 0 ? "" : `:${pad(seconds % 60)}`;
  return `${wall.toISOString().slice(0, 19)}${off < 0 ? "-" : "+"}${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}${suffix}`;
}

const isNonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && !Object.is(v, -0) && v >= 0 && v <= 2_147_483_647;
function parseRel(msg: string, now: Now): ResetHit | undefined {
  const rel = REL_RE.exec(msg);
  if (rel === null) return undefined;
  let sec = 0;
  RP_RE.lastIndex = 0;
  for (let pt = RP_RE.exec(rel[1] ?? ""); pt !== null; pt = RP_RE.exec(rel[1] ?? "")) {
    const u = (pt[2] ?? "").toLowerCase()[0];
    sec += +(pt[1] ?? 0) * (u === "d" ? 86_400 : u === "h" ? 3_600 : u === "m" ? 60 : 1);
    if (!Number.isSafeInteger(sec) || sec > 315_360_000_000) deferNow("duration out of range");
  }
  const ms = now.ms + sec * 1_000;
  return sec > 0 ? { ts: fmtOff(ms, now.off), ms, rel: true } : undefined;
}
const fractionMs = (value: string | undefined): number =>
  Number("0." + (value ?? "0").slice(0, 6)) * 1000;

function storedOffset(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (raw === "Z") return 0;
  const m = ZONE_OFF_RE.exec(raw);
  if (m === null) return NaN;
  const minutes =
    Number(m[2]) * 60 + Number(m[3] ?? 0) + (Number(m[4] ?? 0) + fractionMs(m[5]) / 1000) / 60;
  return minutes < 1440 ? (m[1] === "-" ? -minutes : minutes) : NaN;
}

/** Python parse_time for stored window, group and ledger timestamps. */
export function parseWinTime(
  raw: YamlValue | undefined,
  now: Now,
): { ts: string; ms: number; off: number } | undefined {
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const m = WIN_ISO_RE.exec(String(raw).trim());
  if (m === null) return undefined;
  const dateOnly = m[4] === undefined && String(raw).trim().length === 10;
  const wall = wallDate(
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
    Number(m[4] ?? (dateOnly ? 23 : 0)),
    Number(m[5] ?? (dateOnly ? 59 : 0)),
    Number(m[6] ?? (dateOnly ? 59 : 0)),
  );
  const off = storedOffset(m[8], now.off);
  const ms = wall - off * 60_000 + fractionMs(m[7]);
  return Number.isFinite(ms) ? { ts: fmtOff(wall - off * 60_000, off), ms, off } : undefined;
}

export function parseReset(
  msg: string,
  now: Now,
  qtz: YamlValue | undefined,
): ResetHit | undefined {
  for (let i = 0; i < msg.length; i += 1)
    if (msg.charCodeAt(i) > 127 && UNI_DIG.test(msg[i] ?? "")) deferNow("non-ASCII digits");
  const rel = parseRel(msg, now);
  if (rel !== undefined) return rel;
  const explicit = TZ_RE.exec(msg)?.[1];
  const iso = ISO_RE.exec(msg);
  if (iso !== null) {
    const [y, mo, d] = (iso[1] ?? "").split("-").map(Number);
    const [h, mi, s] =
      iso[2] !== undefined ? [+iso[2], +(iso[3] ?? 0), +(iso[4] ?? 0)] : [23, 59, 59];
    const wall = wallDate(y ?? 0, mo ?? 0, d ?? 0, h, mi, s);
    const given = iso[5];
    const hit =
      given === undefined
        ? datedReset(wall, now.off, resetZone(explicit))
        : datedReset(wall, offMin(given));
    return { ...hit, rel: false };
  }
  const hit = nonIsoReset(msg, now, explicit, qtz);
  return hit === undefined ? undefined : { ...hit, rel: false };
}
function matchLag(
  records: readonly YamlMap[],
  hit: ResetHit,
  now: Now,
  lag: number,
): { idx: number; ts: string } | undefined {
  const hits: { idx: number; ts: string }[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const rec = parseWinTime(records[i]?.get("resets_at"), now);
    if (
      rec !== undefined &&
      rec.ms > now.ms &&
      rec.ms - hit.ms >= -lag * 60_000 &&
      rec.ms - hit.ms <= 120_000
    )
      hits.push({ idx: i, ts: rec.ts });
  }
  return hits.length === 1 ? hits[0] : undefined;
}
function matchTol(
  records: readonly YamlMap[],
  hit: ResetHit,
  now: Now,
  snap: boolean,
): { idx: number; ts: string } | undefined {
  let best: { idx: number; ts: string; gap: number } | undefined;
  for (let i = 0; i < records.length; i += 1) {
    const rec = parseWinTime(records[i]?.get("resets_at"), now);
    if (rec === undefined || rec.ms <= now.ms) continue;
    const gap = Math.abs(rec.ms - hit.ms);
    if (
      gap < 120_000 ? best === undefined || gap < best.gap : gap === 120_000 && best === undefined
    )
      best = { idx: i, ts: rec.ts, gap };
  }
  return best === undefined ? undefined : { idx: best.idx, ts: snap ? best.ts : hit.ts };
}
/** Port of `_window_at_reset` + `_confirm_exhausted_window` reset snapping (#618). */
export function matchWindow(
  records: readonly YamlMap[],
  hit: ResetHit | undefined,
  now: Now,
  lagPref: YamlValue | undefined,
): { idx: number; ts: string } | undefined {
  if (hit === undefined || hit.ms <= now.ms) return undefined;
  const lag = hit.rel ? (isNonNegInt(lagPref) ? lagPref : 60) : undefined;
  return lag !== undefined && lag > 0
    ? matchLag(records, hit, now, lag)
    : matchTol(records, hit, now, lag !== undefined);
}
export function isCap(a: YamlMap, m: string): boolean {
  if (Q_RE.test(m)) return false;
  if (CAP_RE.test(m)) return true;
  const extra = preference(a, "capacity.patterns");
  return (
    Array.isArray(extra) &&
    extra.some(
      (pattern) =>
        typeof pattern === "string" &&
        pattern.trim() !== "" &&
        casefold(m).includes(casefold(pattern)),
    )
  );
}

const ZONE_KEY = pythonRegex(String.raw`^[A-Za-z0-9_+.-]+(?:/[A-Za-z0-9_+.-]+)*\Z`);
const MONTH_DAY = String.raw`\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?`;
const YEAR = String.raw`,?\s*(\d{4})?,?\s*(?:at\s*)?`;
const MONTH_12H = pythonRegex(
  MONTH_DAY + YEAR + String.raw`(\d{1,2})(?::(\d{2}))?\s*([AaPp][Mm])\b`,
);
const MONTH_24H = pythonRegex(MONTH_DAY + YEAR + String.raw`(\d{1,2}):(\d{2})\b`);
const MONTH_DATE = pythonRegex(MONTH_DAY + String.raw`(?:,?\s*(\d{4}))?\b`);
const CLOCK = String.raw`(\d{1,2})(?::(\d{2}))?\s*([ap]m)?`;
const EXPLICIT = pythonRegex(String.raw`\bresets?\s+(?:at\s+)?` + CLOCK + String.raw`\s*\(`, "i");
const CONFIGURED = pythonRegex(
  String.raw`\b(?:resets?\s+(?:at\s+)?|try again at\s+)` +
    CLOCK +
    String.raw`(?=(?:(?![\r\n])\s)*(?:$|[\r\n·•]|[.!;,](?:\s|$)))`,
  "i",
);
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
type Instant = { ms: number; ts: string };

type Zone = (ms: number) => number;
const ZONE_OFFSET = pythonRegex(String.raw`([+-])(\d{2}):(\d{2})(?::(\d{2}))?`);
const DAY = 86_400_000;

function resetZone(value: unknown): Zone | undefined {
  if (typeof value !== "string" || !ZONE_KEY.test(value)) return undefined;
  if (value.split("/").some((part) => part === "." || part === "..")) return undefined;
  const present = existsSync(`/usr/share/zoneinfo/${value}`);
  if (!present && existsSync("/usr/share/zoneinfo/UTC")) return undefined;
  try {
    const format = new Intl.DateTimeFormat("en-US", {
      timeZone: value,
      timeZoneName: "longOffset",
    });
    return (ms) => {
      const label = format
        .formatToParts(new Date(ms))
        .find((p) => p.type === "timeZoneName")?.value;
      const offset = ZONE_OFFSET.exec(label ?? "");
      if (offset === null) return 0;
      const minutes = Number(offset[2]) * 60 + Number(offset[3]) + Number(offset[4] ?? 0) / 60;
      return offset[1] === "-" ? -minutes : minutes;
    };
  } catch {
    if (present) deferNow("host reset zone needs Python");
    return undefined;
  }
}

const offsetsAt = (zone: Zone, wall: number): number[] => [
  ...new Set([zone(wall - DAY), zone(wall), zone(wall + DAY)]),
];

function wallDate(y: number, mo: number, d: number, h: number, mi: number, s: number): number {
  const p = new Date(0);
  p.setUTCFullYear(y, mo - 1, d);
  p.setUTCHours(h, mi, s, 0);
  const validDay = p.getUTCFullYear() === y && p.getUTCMonth() === mo - 1 && p.getUTCDate() === d;
  return validDay && y >= 1 && y <= 9999 && h <= 23 && mi <= 59 && s <= 59 ? p.getTime() : NaN;
}

/** For dated messages, Python attaches the zone with fold=0, including inside a gap. */
function datedReset(wall: number, fallback: number, zone?: Zone): Instant {
  if (!Number.isFinite(wall)) deferNow("invalid reset date");
  let offset = fallback;
  if (zone !== undefined) {
    const offsets = offsetsAt(zone, wall).sort((a, b) => b - a);
    // The earlier mapping wins a fold. In a gap its instant still has the pre-gap offset.
    offset =
      offsets.find((o) => zone(wall - o * 60_000) === o) ?? zone(wall - (offsets[0] ?? 0) * 60_000);
  }
  const ms = wall - offset * 60_000;
  return { ms, ts: fmtOff(ms, offset) };
}

function namedReset(msg: string, now: Now, zone: Zone | undefined): Instant | undefined {
  const m = MONTH_12H.exec(msg) ?? MONTH_24H.exec(msg) ?? MONTH_DATE.exec(msg);
  if (m === null) return undefined;
  const year = Number(m[3] ?? now.ts.slice(0, 4));
  const month = MONTHS.indexOf(m[1] ?? "") + 1;
  const day = Number(m[2]);
  const hour =
    m[6] === undefined
      ? Number(m[4] ?? 23)
      : (Number(m[4]) % 12) + (m[6].toLowerCase() === "pm" ? 12 : 0);
  const minute = Number(m[5] ?? (m[4] === undefined ? 59 : 0));
  const second = m[4] === undefined ? 59 : 0;
  const hit = datedReset(wallDate(year, month, day, hour, minute, second), now.off, zone);
  return m[3] === undefined && hit.ms <= now.ms
    ? datedReset(wallDate(year + 1, month, day, hour, minute, second), now.off, zone)
    : hit;
}

function timeOnly(msg: string, now: Now, zone: Zone, explicit: boolean): Instant | undefined {
  const m = (explicit ? EXPLICIT : CONFIGURED).exec(msg);
  if (m === null || (m[2] === undefined && m[3] === undefined)) return undefined;
  const hour = Number(m[1]);
  const minute = Number(m[2] ?? 0);
  if (minute > 59 || (m[3] !== undefined ? hour < 1 || hour > 12 : hour > 23)) return undefined;
  const h = m[3] === undefined ? hour : (hour % 12) + (m[3].toLowerCase() === "pm" ? 12 : 0);
  const local = now.ms + zone(now.ms) * 60_000;
  const first = Math.floor(local / DAY) * DAY + (h * 60 + minute) * 60_000;
  for (let day = 0; day < 3; day++) {
    const start = first + day * DAY;
    const offsets = offsetsAt(zone, start).sort((a, b) => b - a);
    for (let shift = 0; shift <= 1440; shift++) {
      const wall = start + shift * 60_000;
      const valid = offsets.filter((o) => zone(wall - o * 60_000) === o);
      const offset = valid.find((o) => wall - o * 60_000 > now.ms);
      if (offset !== undefined) {
        const ms = wall - offset * 60_000;
        return { ms, ts: fmtOff(ms, offset) };
      }
      if (valid.length > 0) break;
    }
  }
  return undefined;
}

function nonIsoReset(
  msg: string,
  now: Now,
  explicit: string | undefined,
  configured: unknown,
): Instant | undefined {
  const zone = resetZone(explicit);
  const dated = namedReset(msg, now, zone);
  if (dated !== undefined) return dated;
  const clockZone = explicit === undefined ? resetZone(configured) : zone;
  if (clockZone !== undefined) return timeOnly(msg, now, clockZone, explicit !== undefined);
  return undefined;
}
