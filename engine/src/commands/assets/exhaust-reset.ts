// Reset parsing and capacity check for K5 `exhaust` (#618).
import { resolve } from "node:path";

import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { openThread } from "../../host/thread.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
import { deferNow } from "../shared/result.ts";

export { flagStamp, localStamp, openThread, resolve };
export type Now = { ts: string; ms: number; off: number };

const re = (p: string, f?: string) => pythonRegex(p, f);
const CAP_W = "at capacity|overloaded|temporarily unavailable|service unavailable|high load".split(
  "|",
);
const Q_RE = re(
  String.raw`(?<![A-Za-z0-9])(?:usage[ _-]+limits?|weekly[ _-]+limits?|quotas?|rate[ _-]?limits?|\d+[ -]hour[ -]+limits?)(?![A-Za-z0-9])`,
  "i",
);
const CAP_RE = re(
  String.raw`^\s*(?:503|529)(?:\s+service\s+unavailable)?\s*\Z|\b(?:(?:http(?:/\d(?:\.\d)?)?|status|error)(?:[ _:-]*code)?[ _:=/-]*(?:503|529)|(?:503|529)[ _:=/-]*(?:http|status|error))\b`,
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
const MON_RE = re(
  String.raw`\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}\b`,
);
const TIME_RE = re(String.raw`\b(?:resets?|try again)\s+(?:at\s+)?\d`, "i");
const TOK_NON = re(String.raw`[^a-z0-9._/-]+`, "g");
const TOK_EDGE = re(String.raw`^[-./_]+|[-./_]+\Z`, "g");
const OFF_RE = re(String.raw`^(Z|[+-]\d{2}:?\d{2})\Z`);
const UNI_DIG = re(String.raw`\p{Nd}`);
export const SPLIT_RE: RegExp = re(String.raw`\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]`, "g");
export const nk = (s: string): string => casefold(s).trim();
const p2 = (n: number) => String(n).padStart(2, "0");
export const sigTok = (v: string): string =>
  nk(v).replace(TOK_NON, "-").replace(TOK_EDGE, "").slice(0, 160) || "unknown";

export const offMin = (raw: string): number => {
  if (raw === "Z") return 0;
  const c = raw.replace(":", "");
  const [hh, mm] = [+c.slice(1, 3), +c.slice(3, 5)];
  if (hh > 23 || mm > 59) deferNow("invalid timezone offset");
  return (c.startsWith("-") ? -1 : 1) * (hh * 60 + mm);
};

export const fmtOff = (utcMs: number, off: number): string => {
  const [d, a] = [new Date(utcMs + off * 60_000), Math.abs(off)];
  const y = d.getUTCFullYear();
  if (!Number.isFinite(utcMs) || y < 1 || y > 9999) deferNow("reset time out of range");
  const z = `${off < 0 ? "-" : "+"}${p2(Math.trunc(a / 60))}:${p2(a % 60)}`;
  return `${String(y).padStart(4, "0")}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}T${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}${z}`;
};

function parseRel(msg: string, now: Now): string | undefined {
  const rel = REL_RE.exec(msg);
  if (rel === null) return undefined;
  let sec = 0;
  RP_RE.lastIndex = 0;
  for (let pt = RP_RE.exec(rel[1] ?? ""); pt !== null; pt = RP_RE.exec(rel[1] ?? "")) {
    const u = (pt[2] ?? "").toLowerCase()[0];
    sec += +(pt[1] ?? 0) * (u === "d" ? 86_400 : u === "h" ? 3_600 : u === "m" ? 60 : 1);
    if (!Number.isSafeInteger(sec) || sec > 315_360_000_000) deferNow("duration out of range");
  }
  return sec > 0 ? fmtOff(now.ms + sec * 1_000, now.off) : undefined;
}

function parseIso(msg: string, tzUtc: boolean, nowOff: number): string | undefined {
  const iso = ISO_RE.exec(msg);
  if (iso === null) return undefined;
  const [y = 0, mo = 0, d = 0] = (iso[1] ?? "").split("-").map(Number);
  const [ht, z] = [iso[2] !== undefined, iso[5] ?? ""];
  const [h, mi, s] = ht ? [+(iso[2] ?? 0), +(iso[3] ?? 0), +(iso[4] ?? 0)] : [23, 59, 59];
  const to = z !== "" && OFF_RE.test(z) ? offMin(z) : tzUtc ? 0 : nowOff;
  const p = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  const ok =
    h <= 23 &&
    mi <= 59 &&
    s <= 59 &&
    p.getUTCFullYear() === y &&
    p.getUTCMonth() === mo - 1 &&
    p.getUTCDate() === d;
  return ok ? fmtOff(p.getTime() - to * 60_000, to) : deferNow("invalid reset date");
}

export function parseReset(msg: string, now: Now, qtz: YamlValue | undefined): string | undefined {
  for (let i = 0; i < msg.length; i += 1)
    if (msg.charCodeAt(i) > 127 && UNI_DIG.test(msg[i] ?? "")) deferNow("non-ASCII digits");
  const rel = parseRel(msg, now);
  if (rel !== undefined) return rel;
  const tzm = TZ_RE.exec(msg);
  if (tzm !== null && tzm[1] !== "UTC" && tzm[1] !== "GMT") deferNow("non-UTC timezone");
  const iso = parseIso(msg, tzm !== null, now.off);
  if (iso !== undefined) return iso;
  if (MON_RE.test(msg)) deferNow("named-month reset needs Python");
  if ((tzm !== null || (typeof qtz === "string" && qtz !== "")) && TIME_RE.test(msg))
    deferNow("time-only reset needs Python");
  return undefined;
}

export function isCap(assets: YamlMap, msg: string): boolean {
  if (Q_RE.test(msg)) return false;
  const ex = preference(assets, "capacity.patterns");
  const ws = Array.isArray(ex)
    ? [...CAP_W, ...ex.filter((x): x is string => typeof x === "string" && x.trim() !== "")]
    : CAP_W;
  return CAP_RE.test(msg) || ws.some((w) => casefold(msg).includes(casefold(w)));
}
