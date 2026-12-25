// Reset parsing, capacity check, and N2-N4 guards for K5 `exhaust` (#618).
import { resolve } from "node:path";

import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { openThread } from "../../host/thread.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
import { deferNow } from "../shared/result.ts";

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
  String.raw`^(\d{4}-\d{2}-\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?)?\Z`,
);
const DIGIT_RE = re(String.raw`\d`);
export const INDIV_RE: RegExp = re(String.raw`individual quota`, "i");
const MON_RE = re(
  String.raw`\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}\b`,
);
const TIME_RE = re(String.raw`\b(?:resets?|try again)\s+(?:at\s+)?\d`, "i");
const TOK_NON = re(String.raw`[^a-z0-9._/-]+`, "g");
const TOK_EDGE = re(String.raw`^[-./_]+|[-./_]+\Z`, "g");
const OFF_RE = re(String.raw`^(Z|[+-]\d{2}:?\d{2})\Z`);
const ISO_OFF_RE = re(String.raw`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})\Z`);
const BAD_CTRL = re(String.raw`[^\x20-\x7e]`);
const BAD_TID = re(String.raw`[\s,|]|[^\x20-\x7e]`);
const UNI_DIG = re(String.raw`\p{Nd}`);
export const SPLIT_RE: RegExp = re(String.raw`\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]`, "g");
export const nk = (s: string): string => casefold(s).trim();
const p2 = (n: number) => String(n).padStart(2, "0");
export const nonIso = (r: string): boolean => r !== "" && !ISO_OFF_RE.test(r);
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
export const fmtOff = (ms: number, off: number): string => {
  const [d, a] = [new Date(ms + off * 60_000), Math.abs(off)];
  const y = d.getUTCFullYear();
  if (!Number.isFinite(ms) || y < 1 || y > 9999) deferNow("reset out of range");
  return `${String(y).padStart(4, "0")}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}T${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}${off < 0 ? "-" : "+"}${p2(Math.trunc(a / 60))}:${p2(a % 60)}`;
};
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
function parseIsoMatch(
  m: RegExpExecArray,
  tzUtc: boolean,
  nowOff: number,
  strict: boolean,
): { ts: string; ms: number } | undefined {
  const [y = 0, mo = 0, d = 0] = (m[1] ?? "").split("-").map(Number);
  const [h, mi, s] = m[2] !== undefined ? [+m[2], +(m[3] ?? 0), +(m[4] ?? 0)] : [23, 59, 59];
  const z = m[5] ?? "";
  const to = z !== "" && OFF_RE.test(z) ? offMin(z) : tzUtc ? 0 : nowOff;
  const p = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  const ok =
    h <= 23 &&
    mi <= 59 &&
    s <= 59 &&
    p.getUTCFullYear() === y &&
    p.getUTCMonth() === mo - 1 &&
    p.getUTCDate() === d;
  if (!ok) return strict ? undefined : deferNow("invalid reset date");
  const ms = p.getTime() - to * 60_000;
  return { ts: fmtOff(ms, to), ms };
}
function parseWinTime(
  raw: YamlValue | undefined,
  now: Now,
): { ts: string; ms: number } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") deferNow("window resets_at not text");
  const t = raw.trim();
  if (t === "") return undefined;
  const m = WIN_ISO_RE.exec(t);
  if (m === null) return DIGIT_RE.test(t) ? deferNow("window resets_at format") : undefined;
  return parseIsoMatch(m, false, now.off, true);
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
  const tzm = TZ_RE.exec(msg);
  if (tzm !== null && tzm[1] !== "UTC" && tzm[1] !== "GMT") deferNow("non-UTC timezone");
  const iso = ISO_RE.exec(msg);
  if (iso !== null) {
    const hit = parseIsoMatch(iso, tzm !== null, now.off, false);
    if (hit !== undefined) return { ...hit, rel: false };
  }
  if (
    MON_RE.test(msg) ||
    ((tzm !== null || (typeof qtz === "string" && qtz !== "")) && TIME_RE.test(msg))
  )
    deferNow("reset format needs Python");
  return undefined;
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
export const isCap = (a: YamlMap, m: string): boolean =>
  !Q_RE.test(m) &&
  (preference(a, "capacity.patterns") !== undefined
    ? deferNow("custom capacity patterns")
    : CAP_RE.test(m));
