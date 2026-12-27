import { parseAbsoluteReset, parseRelativeReset } from "../../circuit/quota-status.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { resetZone, type Zone } from "./reset-zone.ts";

export type ResetStamp = { readonly ms: number; readonly off: number };
type Wall = readonly [number, number, number, number, number, number];

const ZONE_PAREN = String.raw`\((UTC|GMT|[A-Za-z_][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)+)\)`;
const ZONE_PAREN_RE = pythonRegex(ZONE_PAREN);
const ZONE_PARENS_RE = pythonRegex(ZONE_PAREN, "g");
const ISO_OFF_RE = pythonRegex(
  String.raw`\d{4}-\d{2}-\d{2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(Z|[+-]\d{2}:?\d{2})?)?`,
);
const TIME_EXP_RE = pythonRegex(
  String.raw`\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)?\s*\(`,
  "i",
);
const TIME_PREF_RE = pythonRegex(
  String.raw`\b(?:resets?\s+(?:at\s+)?|try again at\s+)(\d{1,2})(?::(\d{2}))?\s*([ap]m)?(?=(?:(?!\r|\n)\s)*(?:$|[\r\n·•]|[.!;,](?:\s|$)))`,
  "i",
);
const offOfTok = (t: string): number => {
  const c = t.replace(":", "");
  return t === "Z" ? 0 : (t[0] === "-" ? -1 : 1) * (+c.slice(1, 3) * 60 + +c.slice(3, 5));
};
const toWall = (s: string): Wall => [
  +s.slice(0, 4),
  +s.slice(5, 7),
  +s.slice(8, 10),
  +s.slice(11, 13),
  +s.slice(14, 16),
  +s.slice(17, 19),
];
const wallOf = (ms: number): Wall => toWall(new Date(ms).toISOString());

export const isValidZone = (name: string): boolean => resetZone(name) !== undefined;
const wallParts = (ms: number, tz: Zone): Wall => wallOf(ms + tz(ms) * 60_000);
const validInstants = (w: Wall, tz: Zone): number[] => {
  const approx = Date.UTC(w[0], w[1] - 1, w[2], w[3], w[4], w[5]);
  const offs = new Set([tz(approx - 50_400_000), tz(approx), tz(approx + 50_400_000)]);
  const hits = [...offs]
    .map((o) => approx - o * 60_000)
    .filter((c) => wallParts(c, tz).every((v, i) => v === w[i]));
  return [...new Set(hits)].sort((a, b) => a - b);
};

function parseTimeOnly(msg: string, nowMs: number, tz: Zone, explicit: boolean): ResetStamp | null {
  const m = (explicit ? TIME_EXP_RE : TIME_PREF_RE).exec(msg);
  if (m === null || (m[2] === undefined && m[3] === undefined)) return null;
  let [h, mi, mer] = [Number(m[1]), Number(m[2] ?? 0), m[3]?.toLowerCase()];
  if (mi > 59 || (mer !== undefined ? h < 1 || h > 12 : h > 23)) return null;
  if (mer !== undefined) h = (h % 12) + (mer === "pm" ? 12 : 0);
  const [ly, lmo, ld] = wallParts(nowMs, tz);
  for (let d = 0; d < 3; d += 1) {
    const base = Date.UTC(ly, lmo - 1, ld + d, h, mi, 0);
    for (let off = 0; off <= 1440; off += 1) {
      const valid = validInstants(wallOf(base + off * 60_000), tz);
      const fut = valid.find((ms) => ms > nowMs);
      if (fut !== undefined) return { ms: fut, off: tz(fut) };
      if (valid.length > 0) break;
    }
  }
  return null;
}

// Python's fold=0 is the first instant; a wall time in a gap has none.
const instantOf = (w: Wall, tz: Zone): number =>
  validInstants(w, tz)[0] ?? deferNow("reset wall time falls in a DST gap");

/** A wall time in an explicit zone. Python infers a missing year from `now`, not from the zone. */
function zonedReset(msg: string, nowMs: number, nowOff: number, tz: Zone): number | null {
  const year = wallOf(nowMs + nowOff * 60_000)[0];
  const abs = parseAbsoluteReset(msg, Date.UTC(year, 0, 1));
  if (abs === null) return null;
  const inferred = parseAbsoluteReset(msg, Date.UTC(year + 4, 0, 1)) !== abs;
  const [y, mo, d, h, mi, s] = wallOf(abs);
  const ms = instantOf([inferred ? year : y, mo, d, h, mi, s], tz);
  return inferred && ms <= nowMs ? instantOf([year + 1, mo, d, h, mi, s], tz) : ms;
}

export function parseResetZoned(
  msg: string,
  nowMs: number,
  nowOff: number,
  timeZone?: string,
): ResetStamp | null {
  const rel = parseRelativeReset(msg, nowMs);
  if (rel !== null) return { ms: rel, off: nowOff };
  const tzm = ZONE_PAREN_RE.exec(msg)?.[1];
  const ez = resetZone(tzm);
  // A parenthetical that is no zone leaves the wall time in the zone of `now`, as in Python.
  const clean = msg.replace(ZONE_PARENS_RE, "(?)");
  const isoOff = ISO_OFF_RE.exec(msg)?.[1];
  if (ez !== undefined && isoOff === undefined) {
    const ms = zonedReset(clean, nowMs, nowOff, ez);
    if (ms !== null) return { ms, off: ez(ms) };
  } else {
    const abs = parseAbsoluteReset(clean, nowMs, nowOff);
    if (abs !== null) return { ms: abs, off: isoOff === undefined ? nowOff : offOfTok(isoOff) };
  }
  const timeTz = tzm !== undefined ? ez : resetZone(timeZone);
  return timeTz === undefined ? null : parseTimeOnly(msg, nowMs, timeTz, tzm !== undefined);
}
