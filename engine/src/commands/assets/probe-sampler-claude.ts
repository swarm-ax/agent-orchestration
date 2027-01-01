import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import {
  floatRepr,
  isDict,
  isList,
  PyFloat,
  PyInt,
  type PyJson,
  type PyObject,
} from "../landing/forge/py-json.ts";
import { pyStr, pyTruthy } from "../landing/forge/py-value.ts";
import { pyJoin, pyNormpath } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import {
  checkCachePath,
  dict,
  EMPTY,
  finite,
  nestedText,
  plainDict,
  readRecord,
  reflected,
  rewriteCache,
  saveCache,
  toFloat,
  tryRealpath,
  type Value,
} from "./probe-claude-cache.ts";
import {
  prepareUsage,
  retrySeconds,
  type Decoded,
  type Options,
} from "./probe-claude-transport.ts";
import * as s from "./probe-sampler-common.ts";

const DECIMAL = pythonRegex(
  String.raw`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?\Z`,
);
const UNDERSCORE = pythonRegex(String.raw`(?<=[0-9])_(?=[0-9])`, "g");
const NON_HEADER = pythonRegex(String.raw`[^\x20-\x7e]`);
type Window = { -readonly [K in keyof s.ProbeRecord]: s.ProbeRecord[K] };

/** The finite percentage in a spend field. Python skips a bool, NaN or infinity but not an int
 * that overflows. */
function percent(value: Value): number | undefined {
  const n = typeof value === "boolean" ? undefined : toFloat(value);
  if (value instanceof PyInt && !finite(n)) throw new RangeError("int too large for a float");
  return finite(n) ? n : undefined;
}

/** `core.parse_time(value, now)`, which reads the text of a number. */
const resetTime = (value: Value, now: s.ProbeNow): number | undefined =>
  s.sampleTime(value instanceof PyFloat ? String(value) : value, now);

function tokenOf(data: PyObject): string | undefined {
  const nested = data.get("claudeAiOauth");
  const token = dict(pyTruthy(nested) ? nested : data.get("oauth")).get("accessToken");
  if (typeof token === "string") return token;
  const top = data.get("accessToken");
  return typeof top === "string" ? top : undefined;
}

// Recover whole microseconds before dividing once, as datetime.timestamp does.
function epochSeconds(now: s.ProbeNow): number {
  const whole = Math.trunc(now.ms);
  return Number.isInteger(now.ms)
    ? now.ms / 1000
    : (whole * 1000 + Math.round((now.ms - whole) * 1000)) / 1_000_000;
}

/** The second `datetime.fromtimestamp` shows. It first rounds to the microsecond. */
function wholeSecond(stamp: number): number {
  const whole = Math.trunc(stamp);
  return whole + Math.floor(Math.round((stamp - whole) * 1e6) / 1e6);
}

const outsideUtc = (stamp: number) => Number.isNaN(s.utcEpoch(wholeSecond(stamp) * 1000));

function clock(stamp: number): string {
  return `${s.utcSeconds(wholeSecond(stamp) * 1000).slice(11, 16)}Z`;
}

function standardWindow(value: Value, window: string, now: s.ProbeNow): s.UsageWindow | undefined {
  const raw = dict(value).get("utilization");
  if (raw === undefined || raw === null) return undefined;
  const reset = resetTime(dict(value).get("resets_at"), now);
  if (Number.isNaN(reset) || (reset !== undefined && reset <= now.ms)) return undefined;
  const text = typeof raw === "string" ? s.asciiDigits(s.strip(raw)).replace(UNDERSCORE, "") : "";
  const pct = toFloat(raw) ?? (DECIMAL.test(text) ? Number(text) : NaN);
  if (!finite(pct)) throw new TypeError("invalid utilization");
  return { used_percent: pct, window, resets_at: reset === undefined ? null : s.utcSeconds(reset) };
}

function spendWindow(
  window: string,
  used: number | undefined,
  exhausted: boolean,
  informational: boolean,
): Window | undefined {
  if (used === undefined && !exhausted) return undefined;
  const out: Window = { used_percent: used ?? 100, window, resets_at: null };
  if (informational) out.informational = true;
  if (exhausted) out.status = "exhausted";
  return out;
}

function fixed(value: number, places: number): string {
  if (!finite(value)) return floatRepr(value);
  // At a binary tie Python rounds to the even last digit.
  const abs = Math.abs(value);
  const half = 2 ** (-places - 1);
  // toFixed switches to exponent notation here. All doubles this large
  // are integral, but the shortest decimal spelling can lose low digits.
  if (abs >= 1e21) return BigInt(value).toString() + (places ? "." + "0".repeat(places) : "");
  const out = abs.toFixed(places);
  const even = abs % (4 * half) === half ? out.slice(0, -1) + String(Number(out.at(-1)) - 1) : out;
  return value < 0 || Object.is(value, -0) ? `-${even}` : even;
}

const precision = (v: Value): v is number => typeof v === "number" && v >= 0 && v <= 6;

/** `f"{raw / 10 ** places:.{places}f}"`. Python divides an int once from all its digits, so the
 * quotient comes from decimal text instead of a float already rounded. */
function scaled(raw: Value, places: number): string {
  if (raw instanceof PyFloat) return fixed(raw.value / 10 ** places, places);
  const value = Number(`${raw instanceof PyInt ? String(raw) : Number(raw)}e-${places}`);
  if (!finite(value)) throw new RangeError("integer division result too large for a float");
  return fixed(value, places);
}

function amount(extra: PyObject, value: Value, key: string): string | undefined {
  const minor = dict(value).get("amount_minor");
  const exponent = dict(value).get("exponent");
  if (toFloat(minor) !== undefined && precision(exponent)) return scaled(minor, exponent);
  const [raw, places] = [extra.get(key), extra.get("decimal_places")];
  if (toFloat(raw) === undefined) return undefined;
  if (typeof places === "boolean") throw new TypeError("invalid currency precision");
  return precision(places) ? scaled(raw, places) : undefined;
}

function spendNote(extra: PyObject, spend: PyObject): string | undefined {
  const amounts: string[] = [];
  for (const [label, key] of [
    ["used", "used_credits"],
    ["limit", "monthly_limit"],
  ] as const) {
    const value = amount(extra, spend.get(label), key);
    if (value !== undefined) amounts.push(`${label} ${value}`);
  }
  if (!amounts.length) return undefined;
  const own = extra.get("currency");
  const currency = pyTruthy(own) ? own : spend.get("currency");
  return `${pyTruthy(currency) ? pyShown(currency) : "currency unspecified"}: ${amounts.join(", ")}`;
}

function bodyResult(body: PyJson, now: s.ProbeNow): s.ProbeSampleOutcome {
  if (!isDict(body)) return s.unverified("usage request failed");
  const active = [
    standardWindow(body.get("five_hour"), "5h", now),
    standardWindow(body.get("seven_day"), "7d", now),
  ].filter((w) => w !== undefined);
  const [extra, spend] = [dict(body.get("extra_usage")), dict(body.get("spend"))];
  const enabled = extra.get("is_enabled") === true || spend.get("enabled") === true;
  const usage = s.usageSample(active, now.ms);
  const windows = [...(usage.windows ?? [])];
  if (enabled) {
    const informational = isDict(body.get("five_hour")) || isDict(body.get("seven_day"));
    const pct = percent(extra.get("utilization")) ?? percent(spend.get("percent"));
    const reached = (cap: PyObject) => cap.get("spend_limit_reached") === true;
    const caps = [spendWindow("monthly", pct, reached(extra), informational)];
    for (const name of ["daily", "weekly"]) {
      const sub = dict(extra.get(name));
      caps.push(spendWindow(name, percent(sub.get("utilization")), reached(sub), informational));
    }
    for (const cap of caps) {
      if (cap === undefined) continue;
      cap.observed_at = s.utcSeconds(now.ms);
      windows.push(cap);
    }
  }
  // Spend can determine the summary only when neither standard bucket was returned.
  const limit = windows.filter((w) => w.informational !== true);
  const summary = active.length
    ? usage
    : limit.sort((a, b) => Number(b.used_percent) - Number(a.used_percent))[0];
  if (!summary) return s.unverified("no active usage windows returned");
  const status_note = enabled ? spendNote(extra, spend) : undefined;
  const fields = { windows, spend_observed: enabled };
  const result: Record<string, unknown> = Object.assign({}, summary, fields);
  if (status_note !== undefined) result.status_note = status_note;
  return { ok: true, result };
}

const noted = (reason: string, last: string): s.ProbeSampleOutcome => ({
  ok: false,
  error: `unverified (${reason})${last}`,
});

const repr = (value: PyJson) => (typeof value === "string" ? s.pyText(value, true) : pyStr(value));

/** `str(value)`. */
const pyShown = (value: Value): string =>
  typeof value === "string" ? value : nestedText(value ?? null, repr);

// The suffix depends only on the cache, so it is worded before any request.
function lastKnown(result: PyObject | undefined, fetched: number): string {
  if (!result) return "";
  const [used, window] = [result.get("used_percent"), result.get("window")];
  return `; last known ${pyShown(used)}% of ${pyShown(window)} at ${clock(fetched)}`;
}

export type ClaudeAccount = {
  readonly shown: string;
  readonly open: string;
  readonly lexical: string;
  readonly real?: string;
};

/** SHA-256 fingerprint of the account's OAuth token, or undefined when missing/empty. */
export function claudeTokenDigest(open: string): string | undefined {
  const token = tokenOf(readRecord(`${open}/.credentials.json`));
  return token === undefined || token === ""
    ? undefined
    : createHash("sha256").update(token, "utf8").digest("hex");
}

type PrepareOptions = Options & { readonly account?: ClaudeAccount };
type ClaudePlan = s.ProbeSampleOutcome | (() => s.ProbeSampleOutcome);

function resolveAccount(
  cfg: s.ProbeConfig,
  context: s.ProbeSamplerContext,
  env: s.Env,
): ClaudeAccount {
  const fallback = s.textOr(env.CLAUDE_CONFIG_DIR, "~/.claude");
  const setting =
    typeof cfg.config_dir === "string" ? s.textOr(cfg.config_dir, fallback) : fallback;
  const shown = s.expandHome(setting, env);
  if (context.cwd === undefined) return { shown, open: shown, lexical: resolve(shown) };
  const open = pyJoin(context.cwd, shown);
  return { shown, open, lexical: pyNormpath(open) };
}

export function probeClaude(
  cfg: s.ProbeConfig,
  now: s.ProbeNow,
  context: s.ProbeSamplerContext,
  options: Options = {},
): s.ProbeSampleOutcome {
  const plan = prepareClaude(cfg, now, context, options);
  return typeof plan === "function" ? plan() : plan;
}

export function prepareClaude(
  cfg: s.ProbeConfig,
  now: s.ProbeNow,
  context: s.ProbeSamplerContext,
  options: PrepareOptions = {},
): ClaudePlan {
  const env = options.env ?? (context.cwd === undefined ? process.env : {});
  const dir = options.account ?? resolveAccount(cfg, context, env);
  const token = tokenOf(readRecord(`${dir.open}/.credentials.json`));
  if (token === undefined || token === "")
    return s.unverified(`no OAuth credentials in ${dir.shown}`);
  if (NON_HEADER.test(token)) return deferNow("Claude OAuth credential needs Python");
  if (Number.isNaN(s.utcEpoch(now.ms))) return deferNow("Claude usage clock outside UTC range");
  const cacheIdentity = dir.real ?? tryRealpath(dir.open) ?? dir.lexical;
  const key = createHash("sha256").update(cacheIdentity, "utf8").digest("hex").slice(0, 16);
  const path = context.cacheDir ? join(context.cacheDir, `claude-${key}.json`) : undefined;
  if (path !== undefined) checkCachePath(path);
  return cachedUsage(path, now, context, token, () =>
    prepareUsage(env, context.cwd, token, options),
  );
}

function activeCache(raw: Value, now: s.ProbeNow): boolean {
  const windows = isList(raw) ? raw.filter(isDict) : [];
  const active = (w: PyObject) => (resetTime(w.get("resets_at"), now) ?? Infinity) > now.ms;
  return windows.length > 0 && windows.every(active);
}

function readCache(path: string | undefined, token: string) {
  const entry = path === undefined ? EMPTY : readRecord(path);
  // Unknown or unusable fields are ignored below. Only a leaked credential refuses the file.
  if (reflected(entry, token)) deferNow("Claude usage cache reflects the credential");
  const fetched = toFloat(entry.get("fetched_at")) ?? NaN;
  const cached = entry.get("result");
  const result = isDict(cached) && finite(fetched) ? cached : undefined;
  if (result && outsideUtc(fetched)) deferNow("Claude cache fetch time outside UTC range");
  return { entry, result, fetched };
}

function cacheDecision(
  cached: ReturnType<typeof readCache>,
  now: s.ProbeNow,
  context: s.ProbeSamplerContext,
): s.ProbeSampleOutcome | undefined {
  const ts = epochSeconds(now);
  if (
    cached.result &&
    !context.fresh &&
    ts >= cached.fetched &&
    ts - cached.fetched < context.cacheTtl &&
    activeCache(cached.result.get("windows"), now)
  )
    return { ok: true, result: plainDict(cached.result) };
  const backoff = toFloat(cached.entry.get("backoff_until")) ?? 0;
  if (ts < backoff && outsideUtc(backoff))
    deferNow("Claude usage cache timestamp outside UTC range");
  if (ts < backoff)
    return noted(
      `HTTP 429, backing off until ${clock(backoff)}`,
      lastKnown(cached.result, cached.fetched),
    );
  return undefined;
}

function cachedUsage(
  path: string | undefined,
  now: s.ProbeNow,
  context: s.ProbeSamplerContext,
  token: string,
  prepare: () => () => Decoded | undefined,
): ClaudePlan {
  const initial = cacheDecision(readCache(path, token), now, context);
  if (initial !== undefined) return initial;
  // Admit the largest possible Retry-After before starting a charged request.
  if (outsideUtc(epochSeconds(now) + 86400)) deferNow("Claude usage clock outside UTC range");
  const request = prepare();
  return () => {
    // Recheck shared cache state before dispatch so a sibling's 429 cooldown or fresh hit applies.
    const latest = readCache(path, token);
    const decided = cacheDecision(latest, now, context);
    if (decided !== undefined) return decided;
    const reply = request();
    if (reply === undefined) deferNow("Claude usage transport needs Python");
    return settle(
      reply,
      now,
      path,
      { entry: latest.entry, last: lastKnown(latest.result, latest.fetched) },
      token,
    );
  };
}

function settle(
  reply: Decoded,
  now: s.ProbeNow,
  path: string | undefined,
  cache: { entry: PyObject; last: string },
  token: string,
): s.ProbeSampleOutcome {
  const ts = epochSeconds(now);
  // From this point even unexpected decoding or formatting errors must settle locally.
  try {
    if (reply.status === 429) {
      const until = ts + retrySeconds(reply.retryAfter, ts);
      const out = noted(`HTTP 429, backing off until ${clock(until)}`, cache.last);
      const entry = new Map(cache.entry).set("backoff_until", new PyFloat(until));
      rewriteCache(path, entry);
      return out;
    }
    if (Number.isInteger(reply.status) && reply.status >= 300 && reply.status <= 599)
      return noted(`HTTP ${reply.status}`, cache.last);
    if (
      !(Number.isInteger(reply.status) && reply.status >= 200 && reply.status < 300) ||
      reply.body === undefined
    )
      return noted("usage request failed", cache.last);
    const out = bodyResult(reply.body, now);
    if (
      out.ok &&
      typeof out.result.status_note === "string" &&
      out.result.status_note.includes(token)
    )
      return s.unverified("usage request failed");
    if (out.ok) saveCache(path, { result: out.result, fetched_at: ts, backoff_until: 0 });
    return out;
  } catch {
    return s.unverified("usage request failed");
  }
}
