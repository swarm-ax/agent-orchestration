import { pythonRegex } from "../parity/regex.ts";
import type { PoolCircuit } from "./canary.ts";

export type Scope = {
  status?: string;
  exhausted_until?: string | null;
  resets_at?: string | null;
  used_percent?: number;
  window?: string;
  status_note?: string;
  unparsed?: unknown;
  windows?: readonly { status?: string; resets_at?: string | null }[];
};

const UNIT = "days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s";
const SCALE: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
const RELATIVE = pythonRegex(
  String.raw`(?:resets?|try again)\s+in\s+((?:\d+\s*(?:${UNIT})(?![A-Za-z])(?:[\s,]+(?:and\s+)?)?)+)`,
  "i",
);
const PART = pythonRegex(String.raw`(\d+)\s*(${UNIT})(?![A-Za-z])`, "i");
const MONTH = String.raw`\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?`;
const YEAR_AT = String.raw`,?\s*(\d{4})?,?\s*(?:at\s*)?`;
const NAMED = [
  pythonRegex(String.raw`${MONTH}${YEAR_AT}(\d{1,2})(?::(\d{2}))?\s*([AaPp][Mm])\b`),
  pythonRegex(String.raw`${MONTH}${YEAR_AT}(\d{1,2}):(\d{2})\b`),
  pythonRegex(String.raw`${MONTH}(?:,?\s*(\d{4}))?\b`),
];
const MONTHS = "JanFebMarAprMayJunJulAugSepOctNovDec";
const ISO_TEXT = pythonRegex(
  String.raw`(\d{4}-\d{2}-\d{2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?)?`,
);
const ISO_FULL = pythonRegex(
  String.raw`^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$`,
);
const ZONE = pythonRegex(String.raw`\((UTC|GMT|[A-Za-z_][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)+)\)`);
const LINE_BREAK = pythonRegex(String.raw`\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]`);
const truthy = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== "" && value !== 0 && value !== false;
const two = (n: number) => String(n).padStart(2, "0");

function wall(off: number, y: number, mo: number, d: number, h = 23, mi = 59, s = 59) {
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const c = new Date(ms);
  const real = c.getUTCFullYear() === y && c.getUTCMonth() === mo - 1 && c.getUTCDate() === d;
  return real && h < 24 && mi < 60 && s < 60 ? ms - off * 60_000 : null;
}

function offsetOf(text: string | undefined, fallback: number): number {
  if (text === undefined) return fallback;
  const d = text.replace(":", "");
  if (text === "Z") return 0;
  return (text.startsWith("-") ? -1 : 1) * (Number(d.slice(1, 3)) * 60 + Number(d.slice(3, 5)));
}

export function parseTime(value: string | null | undefined, off = 0): number | null {
  const m = ISO_FULL.exec((value ?? "").trim());
  if (m === null) return null;
  const [y = 0, mo = 0, d = 0, h, mi, s] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] ?? 0));
  const at = offsetOf(m[7], off);
  if ((m[4] === undefined && m[7] !== undefined) || Math.abs(at) >= 1440) return null;
  return m[4] === undefined ? wall(at, y, mo, d) : wall(at, y, mo, d, h, mi, s);
}

export function parseRelativeReset(message: string, nowMs: number): number | null {
  let rest = RELATIVE.exec(message)?.[1] ?? "";
  let total = 0;
  for (let m = PART.exec(rest); m !== null; m = PART.exec(rest)) {
    total += Number(m[1]) * (SCALE[(m[2] ?? "s").charAt(0).toLowerCase()] ?? 0);
    rest = rest.slice(m.index + m[0].length);
  }
  return total > 0 && nowMs + total <= 8e15 ? nowMs + total : null;
}

function namedReset(message: string, nowMs: number, off: number): number | null {
  for (const [kind, re] of NAMED.entries()) {
    const m = re.exec(message);
    if (m === null) continue;
    const [month, day] = [MONTHS.indexOf(m[1] ?? "") / 3 + 1, Number(m[2])];
    const year = Number(m[3] ?? new Date(nowMs + off * 60_000).getUTCFullYear());
    const pm = (m[6] ?? "").toLowerCase() === "pm";
    const hour = kind === 0 ? (Number(m[4]) % 12) + (pm ? 12 : 0) : Number(m[4]);
    const at = (y: number) =>
      kind === 2 ? wall(off, y, month, day) : wall(off, y, month, day, hour, Number(m[5] ?? 0), 0);
    const t = at(year);
    return t !== null && m[3] === undefined && t <= nowMs ? at(year + 1) : t;
  }
  return null;
}

export function parseAbsoluteReset(message: string, nowMs: number, offset = 0): number | null {
  const zone = ZONE.exec(message)?.[1];
  if (zone !== undefined && zone !== "UTC" && zone !== "GMT") return null;
  const off = zone === undefined ? offset : 0;
  const iso = ISO_TEXT.exec(message);
  if (iso !== null) {
    const time = `${(iso[2] ?? "").padStart(2, "0")}:${iso[3]}:${(iso[4] ?? "0").padStart(2, "0")}`;
    return parseTime(iso[2] === undefined ? iso[1] : `${iso[1]}T${time}${iso[5] ?? ""}`, off);
  }
  return namedReset(message, nowMs, off);
}

export function parseReset(message: string, nowMs: number, off = 0): number | null {
  return parseRelativeReset(message, nowMs) ?? parseAbsoluteReset(message, nowMs, off);
}

export function formatIso(ms: number, off = 0): string {
  const sign = off < 0 ? "-" : "+";
  const clock = new Date(ms + off * 60_000).toISOString().slice(0, 19);
  return `${clock}${sign}${two(Math.floor(Math.abs(off) / 60))}:${two(Math.abs(off) % 60)}`;
}

export type ExhaustPayload = {
  untilMs: number;
  until: string;
  unparsed: boolean;
  fields: Record<string, unknown>;
  clearKeys: string[];
};

export function exhaustPayload(input: {
  message: string;
  nowMs: number;
  kind: "provider" | "group" | "individual";
  modelId?: string;
  off?: number;
}): ExhaustPayload {
  const off = input.off ?? 0;
  const parsed = parseReset(input.message, input.nowMs, off);
  const unparsed = parsed === null;
  const untilMs = parsed ?? input.nowMs + 3_600_000;
  const until = formatIso(untilMs, off);
  const lines = input.message.split(LINE_BREAK);
  if (lines.at(-1) === "") lines.pop();
  const note = lines.join(" ").replaceAll('"', "'").slice(0, 200);
  const base = { untilMs, until, unparsed, clearKeys: unparsed ? [] : ["unparsed"] };
  if (input.kind === "individual")
    return {
      ...base,
      clearKeys: [],
      fields: { exhausted_models: { [input.modelId ?? ""]: until } },
    };
  const provider = input.kind === "provider";
  const mark = unparsed ? { unparsed: provider ? "true" : true } : {};
  const fields = {
    status: "exhausted",
    exhausted_until: until,
    status_note: provider ? `"${note}"` : note,
    ...mark,
  };
  return { ...base, fields };
}

type ScopeState = { status: string; expired: boolean };

export function scopeState(scope: Scope, nowMs: number, off = 0): ScopeState {
  const status = scope.status ?? "ok";
  if (status !== "exhausted") return { status, expired: false };
  const locked = (scope.windows ?? []).filter((w) => w.status === "exhausted");
  const resets = locked.map((w) => parseTime(w.resets_at, off));
  const fallback = locked.length > 0 ? null : scope.resets_at;
  const lockText = truthy(scope.exhausted_until) ? scope.exhausted_until : fallback;
  const lock = parseTime(lockText, off);
  const times = lock === null ? resets : [...resets, lock];
  if (resets.includes(null) || times.length === 0) return { status, expired: false };
  if (times.some((time) => time !== null && time > nowMs)) return { status, expired: false };
  const open = (w: { resets_at?: string | null }) =>
    (parseTime(w.resets_at, off) ?? Infinity) > nowMs;
  const low = (scope.windows ?? []).some((w) => w.status === "low" && open(w));
  return { status: low ? "low" : "ok", expired: true };
}

type Status = ScopeState & { circuit: string; retryAfterMs: number };

export function statusView(scope: Scope, circuit: PoolCircuit, nowMs: number, off = 0): Status {
  const ticket = circuit.phase === "HALF_OPEN" ? circuit.ticket : null;
  const retryAfterMs = Math.max(
    0,
    Math.max(circuit.cooldownUntilMs, ticket?.expiresAtMs ?? 0) - nowMs,
  );
  return { ...scopeState(scope, nowMs, off), circuit: circuit.phase, retryAfterMs };
}

export function isErrorExhaustion(entry: Scope): boolean {
  const flagged = [entry.status_note, entry.unparsed, entry.exhausted_until !== entry.resets_at];
  return entry.status === "exhausted" && truthy(entry.exhausted_until) && flagged.some(truthy);
}

type Reading = { status: string; percent: number; window?: string; resetsAt?: string | null };

export function recoveredInProbe(prev: Scope, probed: Reading, off = 0): boolean {
  if (probed.status === "exhausted") return false;
  if (probed.window === "reset" || probed.percent === 0) return true;
  if (typeof prev.used_percent === "number" && probed.percent < prev.used_percent) return true;
  const [before, after] = [parseTime(prev.resets_at, off), parseTime(probed.resetsAt, off)];
  const grew = before !== null && after !== null && after > before;
  return truthy(prev.window) && prev.window === probed.window && grew;
}

export function keepErrorExhaustion(prev: Scope, probed: Reading, nowMs: number, off = 0): boolean {
  const until = parseTime(prev.exhausted_until, off) ?? 0;
  return isErrorExhaustion(prev) && until > nowMs && !recoveredInProbe(prev, probed, off);
}

export const PACE_MIN_USED = 25;

const WINDOW_LABEL = pythonRegex(String.raw`^([1-9][0-9]{0,5})([mhdw])\Z`);
const ALIAS = new Map(
  Object.entries({ weekly: "7d", seven_day: "7d", five_hour: "5h", session: "5h", daily: "1d" }),
);

export function windowSeconds(label: string): number | null {
  const key = label.trim().toLowerCase();
  const m = WINDOW_LABEL.exec(ALIAS.get(key) ?? key);
  return m === null
    ? null
    : Number(m[1]) * ({ m: 60, h: 3600, d: 86_400, w: 604_800 }[m[2] ?? "m"] ?? 0);
}

export function paceProjection(input: {
  usedPercent: number;
  windowSeconds: number;
  resetMs: number;
  observedMs: number;
  nowMs: number;
  maxAgeMinutes?: number;
  metered?: boolean;
}): {
  projectedPercent: number;
  remainingPercent: number;
  eligible: boolean;
  nearReset: boolean;
} | null {
  const { usedPercent: used, windowSeconds: span, resetMs, observedMs, nowMs } = input;
  const age = (nowMs - observedMs) / 60_000;
  const elapsed = span - (resetMs - observedMs) / 1000;
  if (!(resetMs > nowMs && age >= 0 && age < (input.maxAgeMinutes ?? 120) && elapsed > 0))
    return null;
  const projectedPercent = used * (span / elapsed);
  if (!Number.isFinite(projectedPercent)) return null;
  const remainingPercent = (100 * (resetMs - nowMs)) / 1000 / span;
  const eligible = elapsed >= span * 0.1 && (input.metered === true || used >= PACE_MIN_USED);
  return { projectedPercent, remainingPercent, eligible, nearReset: remainingPercent <= 15 };
}
