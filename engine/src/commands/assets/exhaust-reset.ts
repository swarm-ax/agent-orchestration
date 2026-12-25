// Reset parsing and capacity check for K5 `exhaust` (#618).
import { resolve } from "node:path";

import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { openThread } from "../../host/thread.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
import { deferNow } from "../shared/result.ts";

export { resolve };
export { flagStamp, localStamp, openThread };

export type Now = { ts: string; ms: number; off: number };

const CAP_W = "at capacity|overloaded|temporarily unavailable|service unavailable|high load".split(
  "|",
);
const MONS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
const re = (p: string, f?: string) => pythonRegex(p, f);
const QUOTA_RE = re(
  String.raw`(?<![A-Za-z0-9])(?:usage[ _-]+limits?|weekly[ _-]+limits?|quotas?|rate[ _-]?limits?|\d+[ -]hour[ -]+limits?)(?![A-Za-z0-9])`,
  "i",
);
const HTTP_CAP_RE = re(
  String.raw`^\s*(?:503|529)(?:\s+service\s+unavailable)?\s*\Z|\b(?:(?:http(?:/\d(?:\.\d)?)?|status|error)(?:[ _:-]*code)?[ _:=/-]*(?:503|529)|(?:503|529)[ _:=/-]*(?:http|status|error))\b`,
  "i",
);
const REL_RE = re(
  String.raw`(?:resets?|try again)\s+in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![A-Za-z])(?:[\s,]+(?:and\s+)?)?)+)`,
  "i",
);
const REL_P_RE = re(
  String.raw`(\d+)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![A-Za-z])`,
  "ig",
);
const TZ_RE = re(String.raw`\((UTC|GMT|[A-Za-z_][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)+)\)`);
const ISO_RE = re(
  String.raw`(\d{4}-\d{2}-\d{2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?)?`,
);
const MON_BASE = String.raw`\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?`;
const M12 = re(
  MON_BASE + String.raw`,?\s*(\d{4})?,?\s*(?:at\s*)?(\d{1,2})(?::(\d{2}))?\s*([AaPp][Mm])\b`,
);
const M24 = re(MON_BASE + String.raw`,?\s*(\d{4})?,?\s*(?:at\s*)?(\d{1,2}):(\d{2})\b`);
const MDY = re(MON_BASE + String.raw`(?:,?\s*(\d{4}))?\b`);
const T_EXP = re(String.raw`\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)?\s*\(`, "i");
const T_IMP = re(
  String.raw`\b(?:resets?\s+(?:at\s+)?|try again at\s+)(\d{1,2})(?::(\d{2}))?\s*([ap]m)?(?=[ \t\v\f]*(?:$|[\r\n·•]|[.!;,](?:\s|$)))`,
  "i",
);
const TOK_NON = re(String.raw`[^a-z0-9._/-]+`, "g");
const TOK_EDGE = re(String.raw`^[-./_]+|[-./_]+\Z`, "g");
const OFF_RE = re(String.raw`^(Z|[+-]\d{2}:?\d{2})\Z`);
export const INDIV_RE: RegExp = re(String.raw`individual quota`, "i");
export const SPLIT_RE: RegExp = re(String.raw`\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]`, "g");
export const nk = (s: string): string => casefold(s).trim();
const pad = (n: number) => String(n).padStart(2, "0");
const hr = (h: number, mer = "") =>
  mer !== "" ? (h % 12) + (mer.toLowerCase() === "pm" ? 12 : 0) : h;

export const sigTok = (v: string): string =>
  casefold(v).trim().replace(TOK_NON, "-").replace(TOK_EDGE, "").slice(0, 160) || "unknown";
export const offMin = (raw: string): number =>
  raw === "Z"
    ? 0
    : (raw.startsWith("-") ? -1 : 1) *
      (+raw.replace(":", "").slice(1, 3) * 60 + +raw.replace(":", "").slice(3, 5));
export const fmtOff = (utcMs: number, off: number): string => {
  const [d, a] = [new Date(utcMs + off * 60_000), Math.abs(off)];
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${off < 0 ? "-" : "+"}${pad(Math.trunc(a / 60))}:${pad(a % 60)}`;
};
const wall = (y: number, mo: number, d: number, h: number, mi: number, s: number, off: number) => {
  const p = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (p.getUTCFullYear() !== y || p.getUTCMonth() !== mo - 1 || p.getUTCDate() !== d)
    deferNow("invalid reset calendar date");
  return p.getTime() - off * 60_000;
};

function parseNamed(msg: string, now: Now, off: number): string | undefined {
  const yr0 = new Date(now.ms + now.off * 60_000).getUTCFullYear();
  const [m12, m24, md] = [M12.exec(msg), M24.exec(msg), MDY.exec(msg)];
  const [m, h, mi, s] =
    m12 !== null
      ? [m12, hr(+(m12[4] ?? 0), m12[6]), +(m12[5] ?? 0), 0]
      : m24 !== null
        ? [m24, +(m24[4] ?? 0), +(m24[5] ?? 0), 0]
        : [md, 23, 59, 59];
  if (m === null) return undefined;
  const [mo, day, hasYr] = [
    MONS.indexOf((m[1] ?? "").toLowerCase()) + 1,
    +(m[2] ?? 0),
    (m[3] ?? "") !== "",
  ];
  let y = hasYr ? +(m[3] ?? yr0) : yr0;
  let ms = wall(y, mo, day, h, mi, s, off);
  if (!hasYr && ms <= now.ms) ms = wall(++y, mo, day, h, mi, s, off);
  return fmtOff(ms, off);
}

function parseTimeOnly(msg: string, now: Now, off: number, exp: boolean): string | undefined {
  const m = (exp ? T_EXP : T_IMP).exec(msg);
  if (m === null || (m[2] === undefined && m[3] === undefined)) return undefined;
  const [rawH, mi, mer] = [+(m[1] ?? 0), +(m[2] ?? 0), m[3]?.toLowerCase() ?? ""];
  if (mi > 59 || (mer !== "" ? rawH < 1 || rawH > 12 : rawH > 23)) return undefined;
  const [h, loc] = [hr(rawH, mer), new Date(now.ms + off * 60_000)];
  for (let d = 0; d < 3; d += 1) {
    const ms =
      Date.UTC(loc.getUTCFullYear(), loc.getUTCMonth(), loc.getUTCDate() + d, h, mi) - off * 60_000;
    if (ms > now.ms) return fmtOff(ms, off);
  }
  return undefined;
}

function parseRelative(msg: string, now: Now): string | undefined {
  const rel = REL_RE.exec(msg);
  if (rel === null) return undefined;
  let sec = 0;
  REL_P_RE.lastIndex = 0;
  for (let pt = REL_P_RE.exec(rel[1] ?? ""); pt !== null; pt = REL_P_RE.exec(rel[1] ?? "")) {
    const u = (pt[2] ?? "").toLowerCase()[0];
    sec += +(pt[1] ?? 0) * (u === "d" ? 86_400 : u === "h" ? 3_600 : u === "m" ? 60 : 1);
  }
  return sec > 0 ? fmtOff(now.ms + sec * 1_000, now.off) : undefined;
}

function parseIso(msg: string, off: number): string | undefined {
  const iso = ISO_RE.exec(msg);
  if (iso === null) return undefined;
  const [y = 0, mo = 0, d = 0] = (iso[1] ?? "").split("-").map(Number);
  const [ht, z] = [iso[2] !== undefined, iso[5] ?? ""];
  const to = z !== "" && OFF_RE.test(z) ? offMin(z) : off;
  const [h, mi, s] = ht ? [+(iso[2] ?? 0), +(iso[3] ?? 0), +(iso[4] ?? 0)] : [23, 59, 59];
  return fmtOff(wall(y, mo, d, h, mi, s, to), to);
}

export function parseReset(msg: string, now: Now, qtz: YamlValue | undefined): string | undefined {
  const rel = parseRelative(msg, now);
  if (rel !== undefined) return rel;
  const tzm = TZ_RE.exec(msg);
  const exp =
    tzm === null
      ? undefined
      : tzm[1] === "UTC" || tzm[1] === "GMT"
        ? 0
        : deferNow("non-UTC reset timezone needs Python");
  const off = exp ?? now.off;
  const iso = parseIso(msg, off);
  if (iso !== undefined) return iso;
  const mon = parseNamed(msg, now, off);
  if (mon !== undefined) return mon;
  if (exp !== undefined) return parseTimeOnly(msg, now, exp, true);
  if (qtz === "UTC" || qtz === "GMT") return parseTimeOnly(msg, now, 0, false);
  return typeof qtz === "string" && qtz !== ""
    ? deferNow("quota_reset_timezone needs Python")
    : undefined;
}

export function isCap(assets: YamlMap, msg: string): boolean {
  if (QUOTA_RE.test(msg)) return false;
  const ex = preference(assets, "capacity.patterns");
  const extra = Array.isArray(ex)
    ? ex.filter((x): x is string => typeof x === "string" && x.trim() !== "")
    : [];
  const low = casefold(msg);
  return HTTP_CAP_RE.test(msg) || [...CAP_W, ...extra].some((w) => low.includes(casefold(w)));
}
