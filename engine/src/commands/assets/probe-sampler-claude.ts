import { join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import {
  floatRepr,
  isDict,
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
  claudeCacheKey,
  clock,
  dict,
  epochSeconds,
  evaluateCaches,
  finite,
  nestedText,
  outsideUtc,
  readRecord,
  resetTime,
  rewriteCache,
  saveCache,
  spendWindowKeys,
  STANDARD_WINDOW_KEYS,
  toFloat,
  tokenDigestOf,
  tryRealpath,
  type CacheRecord,
  type Value,
  type WindowKeyOrders,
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

function tokenOf(data: PyObject): string | undefined {
  const nested = data.get("claudeAiOauth");
  const token = dict(pyTruthy(nested) ? nested : data.get("oauth")).get("accessToken");
  if (typeof token === "string") return token;
  const top = data.get("accessToken");
  return typeof top === "string" ? top : undefined;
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

type BodyDecision = { outcome: s.ProbeSampleOutcome; windowKeyOrders?: WindowKeyOrders };

function bodyResult(body: PyJson, now: s.ProbeNow): BodyDecision {
  if (!isDict(body)) return { outcome: s.unverified("usage request failed") };
  const active = [
    standardWindow(body.get("five_hour"), "5h", now),
    standardWindow(body.get("seven_day"), "7d", now),
  ].filter((w) => w !== undefined);
  const [extra, spend] = [dict(body.get("extra_usage")), dict(body.get("spend"))];
  const enabled = extra.get("is_enabled") === true || spend.get("enabled") === true;
  const usage = s.usageSample(active, now.ms);
  const windows = [...(usage.windows ?? [])];
  const windowKeyOrders: (readonly string[])[] = active.map(() => STANDARD_WINDOW_KEYS);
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
      windowKeyOrders.push(spendWindowKeys(cap));
    }
  }
  // Spend can determine the summary only when neither standard bucket was returned.
  const limit = windows.filter((w) => w.informational !== true);
  const summary = active.length
    ? usage
    : limit.sort((a, b) => Number(b.used_percent) - Number(a.used_percent))[0];
  if (!summary) return { outcome: s.unverified("no active usage windows returned") };
  const status_note = enabled ? spendNote(extra, spend) : undefined;
  const fields = { windows, spend_observed: enabled };
  const result: Record<string, unknown> = Object.assign({}, summary, fields);
  if (status_note !== undefined) result.status_note = status_note;
  return { outcome: { ok: true, result }, windowKeyOrders };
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

export type ClaudePrepared = {
  readonly plan: ClaudePlan;
  readonly tokenDigest: string | undefined;
  readonly verifyToken: () => string | undefined;
  readonly windowKeyOrders: () => WindowKeyOrders | undefined;
};

type PrepareOptions = Options & {
  readonly account?: ClaudeAccount;
  readonly verifyIdentity?: () => boolean;
};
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
  const { plan } = prepareClaudePlan(cfg, now, context, options);
  return typeof plan === "function" ? plan() : plan;
}

export function prepareClaudePlan(
  cfg: s.ProbeConfig,
  now: s.ProbeNow,
  context: s.ProbeSamplerContext,
  options: PrepareOptions = {},
): ClaudePrepared {
  const env = options.env ?? (context.cwd === undefined ? process.env : {});
  const dir = options.account ?? resolveAccount(cfg, context, env);
  const token = tokenOf(readRecord(`${dir.open}/.credentials.json`));
  const tokenDigest = tokenDigestOf(token);
  const verifyToken = () => tokenDigestOf(tokenOf(readRecord(`${dir.open}/.credentials.json`)));
  if (token === undefined || token === "")
    return {
      plan: s.unverified(`no OAuth credentials in ${dir.shown}`),
      tokenDigest,
      verifyToken,
      windowKeyOrders: () => undefined,
    };
  if (NON_HEADER.test(token)) return deferNow("Claude OAuth credential needs Python");
  if (Number.isNaN(s.utcEpoch(now.ms))) return deferNow("Claude usage clock outside UTC range");
  const realId = dir.real ?? tryRealpath(dir.open) ?? dir.lexical;
  const path = context.cacheDir
    ? join(context.cacheDir, `claude-${claudeCacheKey(realId)}.json`)
    : undefined;
  const lexicalPath =
    context.cacheDir && realId !== dir.lexical
      ? join(context.cacheDir, `claude-${claudeCacheKey(dir.lexical)}.json`)
      : undefined;
  if (path !== undefined) checkCachePath(path);
  if (lexicalPath !== undefined) checkCachePath(lexicalPath);
  let orders: WindowKeyOrders | undefined;
  const plan = cachedUsage(
    path,
    lexicalPath,
    now,
    context,
    token,
    () => prepareUsage(env, context.cwd, token, options),
    () => {
      try {
        if (verifyToken() !== tokenDigest) return false;
        if (options.verifyIdentity !== undefined) return options.verifyIdentity();
        return (tryRealpath(dir.open) ?? dir.lexical) === realId;
      } catch {
        return false;
      }
    },
    (next) => {
      orders = next;
    },
  );
  return { plan, tokenDigest, verifyToken, windowKeyOrders: () => orders };
}

function checkCaches(
  path: string | undefined,
  lexicalPath: string | undefined,
  now: s.ProbeNow,
  context: s.ProbeSamplerContext,
  token: string,
  onOrders: (orders: WindowKeyOrders | undefined) => void,
): { latest: CacheRecord; decided: s.ProbeSampleOutcome | undefined } {
  const { latest, choice } = evaluateCaches(path, lexicalPath, now, context, token);
  if (choice === undefined) return { latest, decided: undefined };
  if (choice.kind === "hit") {
    onOrders(choice.windowKeyOrders);
    return { latest, decided: { ok: true, result: choice.result } };
  }
  return {
    latest,
    decided: noted(
      `HTTP 429, backing off until ${clock(choice.until)}`,
      lastKnown(latest.result, latest.fetched),
    ),
  };
}

function cachedUsage(
  path: string | undefined,
  lexicalPath: string | undefined,
  now: s.ProbeNow,
  context: s.ProbeSamplerContext,
  token: string,
  prepare: () => () => Decoded | undefined,
  stillBound: () => boolean,
  onOrders: (orders: WindowKeyOrders | undefined) => void,
): ClaudePlan {
  const initial = checkCaches(path, lexicalPath, now, context, token, onOrders).decided;
  if (initial !== undefined) return initial;
  // Admit the largest possible Retry-After before starting a charged request.
  if (outsideUtc(epochSeconds(now) + 86400)) deferNow("Claude usage clock outside UTC range");
  const request = prepare();
  return () => {
    // Recheck shared cache state before dispatch so a sibling's 429 cooldown or fresh hit applies.
    const { latest, decided } = checkCaches(path, lexicalPath, now, context, token, onOrders);
    if (decided !== undefined) return decided;
    const reply = request();
    if (reply === undefined) deferNow("Claude usage transport needs Python");
    return settle(
      reply,
      now,
      path,
      { entry: latest.entry, last: lastKnown(latest.result, latest.fetched) },
      token,
      stillBound,
      onOrders,
    );
  };
}

function settle(
  reply: Decoded,
  now: s.ProbeNow,
  path: string | undefined,
  cache: { entry: PyObject; last: string },
  token: string,
  stillBound: () => boolean,
  onOrders: (orders: WindowKeyOrders | undefined) => void,
): s.ProbeSampleOutcome {
  const ts = epochSeconds(now);
  // From this point even unexpected decoding or formatting errors must settle locally.
  try {
    if (reply.status === 429) {
      const until = ts + retrySeconds(reply.retryAfter, ts);
      const out = noted(`HTTP 429, backing off until ${clock(until)}`, cache.last);
      const entry = new Map(cache.entry).set("backoff_until", new PyFloat(until));
      if (stillBound()) rewriteCache(path, entry);
      return out;
    }
    if (Number.isInteger(reply.status) && reply.status >= 300 && reply.status <= 599)
      return noted(`HTTP ${reply.status}`, cache.last);
    if (
      !(Number.isInteger(reply.status) && reply.status >= 200 && reply.status < 300) ||
      reply.body === undefined
    )
      return noted("usage request failed", cache.last);
    const { outcome: out, windowKeyOrders } = bodyResult(reply.body, now);
    if (
      out.ok &&
      typeof out.result.status_note === "string" &&
      out.result.status_note.includes(token)
    )
      return s.unverified("usage request failed");
    onOrders(windowKeyOrders);
    // Do not cache a response if the credential or account symlink changed during the request.
    if (out.ok && stillBound())
      saveCache(path, { result: out.result, fetched_at: ts, backoff_until: 0 }, windowKeyOrders);
    return out;
  } catch {
    return s.unverified("usage request failed");
  }
}
