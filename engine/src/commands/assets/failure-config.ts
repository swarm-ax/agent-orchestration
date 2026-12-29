import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { trimNoBom as pyStrip } from "../../plan-catalog/queries.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { parseJson } from "../selection/io.ts";
import { deferNow } from "../shared/result.ts";
import { ledgerRefKey } from "./failure-ledger.ts";
import { isValidZone, parseResetZoned, type ResetStamp } from "./failure-reset.ts";

export { parseResetZoned, type ResetStamp };
export type KnownEntry = {
  readonly pattern: RegExp;
  readonly regexText: string;
  readonly action: string;
};
type Opts = Record<string, (v: unknown) => boolean>;

const ROLES = new Set(["implementer", "reviewer", "orchestrator"]);
const SEVS = new Set(["P0", "P1", "P2", "P3"]);
const MAX_INT = 2 ** 31 - 1;
const DAY_MS = 86_400_000;
const re = (p: string, f?: string): RegExp => pythonRegex(p, f);
export const RETRO_RE: RegExp = re(
  String.raw`^(?:navigation|automated-checks|coding-standards|agents-md|tool-economy|no-ops|information-access|refusal|unknown)\Z`,
);
const NAIVE_TS_RE = re(String.raw`^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?\Z`);
const WS_CHAR_RE = re(String.raw`\s`);
const GLOBAL_FLAGS = re(String.raw`^\(\?([imsu]+)\)`);

export function failureRegex(source: string, flags = "", full = false): RegExp {
  let body = source;
  let prefix = GLOBAL_FLAGS.exec(body);
  const modes = new Set(flags);
  while (prefix !== null) {
    for (const flag of prefix[1] ?? "") modes.add(flag);
    body = body.slice(prefix[0].length);
    prefix = GLOBAL_FLAGS.exec(body);
  }
  const regexFlags = [...modes].join("");
  const pattern = re(body, regexFlags);
  return full ? re(String.raw`\A(?:${body})\Z`, regexFlags) : pattern;
}
const isInt = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isBool = (v: unknown): boolean => typeof v === "boolean";
const isPos = (v: unknown): boolean => isInt(v, 1, MAX_INT);
const asNum = (v: unknown): number | undefined => {
  if (typeof v === "number") return v;
  if (isObj(v) && Object.keys(v).length === 1 && typeof v["\u0000float"] === "number")
    return v["\u0000float"];
  return undefined;
};

type Split = { buf: string; p: number; b: number; t: boolean; rx: boolean; s: boolean };

// The whole state type: a narrower parameter is a copy in a native build.
const bump = (c: string, st: Split): void => {
  if (c === "`") st.t = true;
  else if (c === "(") st.p += 1;
  else if (c === "[") st.b += 1;
  else if (c === ")" && st.p > 0) st.p -= 1;
  else if (c === "]" && st.b > 0) st.b -= 1;
};

function splitPolicyItems(text: string): string[] {
  const out: string[] = [];
  const st: Split = { buf: "", p: 0, b: 0, t: false, rx: false, s: true };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i] ?? "";
    if (st.rx) {
      st.buf += c + (c === "\\" && i + 1 < text.length ? (text[++i] ?? "") : "");
      st.rx = c !== "/";
    } else if (st.t) {
      st.buf += c;
      st.t = c !== "`";
    } else if (st.s && c === "/") [st.rx, st.s, st.buf] = [true, false, st.buf + c];
    else if (c === ";" && st.p === 0 && st.b === 0) {
      const item = pyStrip(st.buf);
      if (item !== "") out.push(item);
      [st.buf, st.s] = ["", true];
    } else {
      bump(c, st);
      if (!WS_CHAR_RE.test(c)) st.s = false;
      st.buf += c;
    }
  }
  const tail = pyStrip(st.buf);
  return tail !== "" ? [...out, tail] : out;
}

const closeSlash = (s: string): number => {
  if (!s.startsWith("/")) return -1;
  for (let i = 1, esc = false; i < s.length; i += 1) {
    const c = s[i] ?? "";
    if (esc) esc = false;
    else if (c === "\\") esc = true;
    else if (c === "/") return i;
  }
  return -1;
};

const knownCmd = (rhs: string, rerun: string): string => {
  if (rhs === "rerun") return rerun;
  const inner = rhs.slice(1, -1);
  return rhs.startsWith("`") && rhs.endsWith("`") && !inner.includes("`") ? pyStrip(inner) : "";
};

function parseKnownItem(item: string, rerun: string): KnownEntry | "free" | "err" {
  const s = pyStrip(item);
  const cl = closeSlash(s);
  const rest = cl < 0 ? s : pyStrip(s.slice(cl + 1));
  const idx = rest.indexOf("=>");
  if (idx < 0) return "free";
  const lhs = cl < 0 ? pyStrip(rest.slice(0, idx)) : s.slice(0, cl + 1);
  const flags = cl < 0 ? "" : pyStrip(rest.slice(0, idx));
  if (flags !== "" || !lhs.startsWith("/") || !lhs.endsWith("/") || lhs.length < 3) return "err";
  const [rx, cmd] = [
    lhs.slice(1, -1).replaceAll("\\/", "/"),
    knownCmd(pyStrip(rest.slice(idx + 2)), rerun),
  ];
  if (rx === "" || cmd === "") return "err";
  try {
    return { pattern: failureRegex(rx, "i"), regexText: rx, action: cmd };
  } catch {
    return deferNow("repo Known failures regex needs Python");
  }
}

export function parsePolicyKnownFailures(
  val: string,
  rerunText: string,
): { known: KnownEntry[]; notes: string[] } {
  const known: KnownEntry[] = [];
  let [errs, free] = [0, false];
  for (const item of splitPolicyItems(val)) {
    const r = parseKnownItem(item, rerunText);
    if (r === "free") free = true;
    else if (r === "err") errs += 1;
    else known.push(r);
  }
  errs += Number(free);
  const n = errs === 1 ? "entry" : "entries";
  return {
    known: free ? [] : known,
    notes: errs > 0 ? [`repo Known failures has ${errs} invalid ${n}; run orch.py policy`] : [],
  };
}

function checkMap(raw: string | undefined, spec: Opts): Record<string, unknown> | undefined {
  const obj = raw === undefined ? undefined : parseJson(raw);
  if (!isObj(obj)) return undefined;
  for (const [k, ok] of Object.entries(spec)) if (k in obj && !ok(obj[k])) return undefined;
  return obj;
}

export function parsePolicyRefusal(raw: string | undefined): Record<string, unknown> {
  const obj = checkMap(raw, {
    retries: (v) => isInt(v, 0),
    reword_first: isBool,
    max_families: isPos,
  });
  const out: Record<string, unknown> = {};
  if (obj !== undefined)
    for (const k of ["retries", "reword_first", "max_families"]) if (k in obj) out[k] = obj[k];
  return out;
}

export function parsePolicyLedgerMap(raw: string | undefined): Record<string, unknown> | undefined {
  const isTz = (v: unknown) =>
    typeof v === "string" && (v === "local" || v === "UTC" || isValidZone(v));
  const isRatio = (v: unknown): boolean => {
    const n = asNum(v);
    return n !== undefined && n >= 0 && n <= 1;
  };
  return checkMap(raw, {
    daily_min_ratio: isRatio,
    daily_min_baseline_rows: isPos,
    daily_timezone: isTz,
    friction_default_category: (v) => typeof v === "string" && RETRO_RE.test(v),
    friction_default_severity: (v) => typeof v === "string" && SEVS.has(v),
    usage_enabled: isBool,
    usage_source_bytes: isPos,
    usage_max_rows: isPos,
  });
}

export function parsePolicyLedger(raw: string | undefined): {
  category?: string;
  severity?: string;
} {
  const obj = parsePolicyLedgerMap(raw);
  if (obj === undefined) return {};
  const [cat, sev] = [obj.friction_default_category, obj.friction_default_severity];
  return {
    ...(typeof cat === "string" ? { category: cat } : {}),
    ...(typeof sev === "string" ? { severity: sev } : {}),
  };
}

const mergeMaps = (base: YamlMap, over: YamlMap): YamlMap => {
  const out: YamlMap = new Map(base);
  for (const [k, v] of Array.from(over)) {
    const prev = base.get(k);
    out.set(k, v instanceof Map ? mergeMaps(prev instanceof Map ? prev : new Map(), v) : v);
  }
  return out;
};

export function mergeHarnessPrefs(assets: YamlMap, harness: string | undefined): YamlMap {
  const hs = assets.get("harnesses");
  const own = harness !== undefined && hs instanceof Map ? hs.get(harness) : undefined;
  const prefs = own instanceof Map ? own.get("preferences") : undefined;
  if (!(prefs instanceof Map)) return assets;
  const patch: YamlMap = new Map();
  for (const k of ["refusal", "quota_reset_timezone"])
    if (prefs.has(k)) patch.set(k, prefs.get(k) as YamlValue);
  if (patch.size === 0) return assets;
  const base = assets.get("preferences");
  return new Map(assets).set(
    "preferences",
    mergeMaps(base instanceof Map ? base : new Map(), patch),
  );
}

const parseTs = (raw: unknown): number => {
  const s = typeof raw === "string" ? raw.replace("Z", "+00:00") : "";
  return s === "" ? NaN : Date.parse(NAIVE_TS_RE.test(s) ? `${s.replace(" ", "T")}Z` : s);
};

const applyRow = (
  active: Map<string, unknown>,
  row: unknown,
  rk: (n: string) => string,
  now: number,
): void => {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return;
  const rec = row as Record<string, unknown>;
  const ev = typeof rec.event === "string" ? rec.event : "";
  if (ev !== "select" && ev !== "complete" && ev !== "instance-hold") return;
  const [r, f, ts] = [
    typeof rec.repo === "string" ? rk(rec.repo) : "",
    ledgerRefKey(rec.ref),
    parseTs(rec.ts),
  ];
  const rawRole = rec.role;
  const role =
    typeof rawRole === "string" && (ROLES.has(rawRole) || rawRole === "unknown")
      ? rawRole
      : "implementer";
  const fresh = !Number.isNaN(ts) && now - ts >= 0 && now - ts < DAY_MS;
  if (r === "" || f === undefined || !fresh || !ROLES.has(role)) return;
  const key = JSON.stringify([r, f, role]);
  if (ev === "select") active.set(key, rawRole);
  else active.delete(key);
};

export function activeRole(
  real: string,
  rk: (n: string) => string,
  now: number,
  repo: string,
  ref: string,
): string | undefined {
  const active = new Map<string, unknown>();
  // No catch: Python reads rows this engine defers on (`NaN`), so a failure here is never "no role".
  for (const { text } of ledgerLines(real))
    if (text.trim() !== "") applyRow(active, parseJson(text), rk, now);
  const pfx = `${JSON.stringify([repo, ref]).slice(0, -1)},`;
  const roles = [...active.entries()].filter(([k]) => k.startsWith(pfx)).map(([, v]) => v);
  return roles.length === 1 && typeof roles[0] === "string" && ROLES.has(roles[0])
    ? roles[0]
    : undefined;
}
