import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { stringifyJsonAscii } from "../../core/json-ascii.ts";
import { replaceFile } from "../../installer/files.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { floatRepr } from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";
import {
  decodeJson,
  requestUsage,
  retrySeconds,
  type Options,
  type Reply,
} from "./probe-claude-transport.ts";
import * as s from "./probe-sampler-common.ts";

const DECIMAL = pythonRegex(
  String.raw`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?\Z`,
);
const UNDERSCORE = pythonRegex(String.raw`(?<=[0-9])_(?=[0-9])`, "g");
const NON_HEADER = pythonRegex(String.raw`[^\x20-\x7e]`);
type Window = { -readonly [K in keyof s.ProbeRecord]: s.ProbeRecord[K] };

const dict = (value: unknown): s.ProbeConfig => (s.isRecord(value) ? value : {});
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const numeric = (value: unknown): value is number | boolean =>
  finite(value) || typeof value === "boolean";

function readRecord(path: string): s.ProbeConfig {
  let fd: number | undefined;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    return fs.fstatSync(fd).isFile() ? dict(decodeJson(fs.readFileSync(fd))) : {};
  } catch {
    return {};
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function tokenOf(data: s.ProbeConfig): string | undefined {
  const oauth = dict(s.truthy(data.claudeAiOauth) ? data.claudeAiOauth : data.oauth);
  if (typeof oauth.accessToken === "string") return oauth.accessToken;
  return typeof data.accessToken === "string" ? data.accessToken : undefined;
}

// json.dump uses ASCII escapes, spaced separators and float timestamps. The zero
// backoff sentinel and rounded standard percentages are integers.
function cacheJson(value: unknown): string {
  if (s.isList(value)) return "[" + value.map(cacheJson).join(", ") + "]";
  if (!s.isRecord(value)) return stringifyJsonAscii(value);
  const fields: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    const asFloat =
      key === "fetched_at" ||
      (key === "backoff_until" && item !== 0) ||
      (key === "used_percent" && ["monthly", "daily", "weekly"].includes(String(value.window)));
    let text = cacheJson(item);
    if (asFloat && finite(item)) text = floatRepr(item);
    else if (key === "used_percent" && finite(item) && Number.isInteger(item))
      text = BigInt(item).toString();
    fields.push(stringifyJsonAscii(key) + ": " + text);
  }
  return "{" + fields.join(", ") + "}";
}

function saveCache(path: string | undefined, entry: object): void {
  if (path === undefined) return;
  const dir = dirname(path);
  try {
    fs.mkdirSync(dir, { recursive: true });
    replaceFile(dir, basename(path), cacheJson(entry));
  } catch {
    // An unwritable cache does not invalidate a quota reading.
  }
}

// Recover whole microseconds before dividing once, as datetime.timestamp does.
function epochSeconds(now: s.ProbeNow): number {
  const whole = Math.trunc(now.ms);
  return Number.isInteger(now.ms)
    ? now.ms / 1000
    : (whole * 1000 + Math.round((now.ms - whole) * 1000)) / 1_000_000;
}

function clock(ms: number): string {
  return `${s.utcSeconds(ms).slice(11, 16)}Z`;
}

function standardWindow(
  value: unknown,
  window: string,
  now: s.ProbeNow,
): s.UsageWindow | undefined {
  if (!s.isRecord(value) || value.utilization === undefined || value.utilization === null)
    return undefined;
  const reset = s.sampleTime(value.resets_at, now);
  if (Number.isNaN(reset) || (reset !== undefined && reset <= now.ms)) return undefined;
  const raw = value.utilization;
  const text = typeof raw === "string" ? s.asciiDigits(s.strip(raw)).replace(UNDERSCORE, "") : "";
  const pct = numeric(raw) ? Number(raw) : DECIMAL.test(text) ? Number(text) : NaN;
  if (!finite(pct)) throw new TypeError("invalid utilization");
  return { used_percent: pct, window, resets_at: reset === undefined ? null : s.utcSeconds(reset) };
}

function spendWindow(
  window: string,
  used: unknown,
  exhausted: boolean,
  informational: boolean,
): Window | undefined {
  if (!finite(used) && !exhausted) return undefined;
  const out: Window = { used_percent: finite(used) ? used : 100, window, resets_at: null };
  if (informational) out.informational = true;
  if (exhausted) out.status = "exhausted";
  return out;
}

function fixed(value: number, places: number): string {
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

const precision = (v: unknown): v is number => finite(v) && Number.isInteger(v) && v >= 0 && v <= 6;

function amount(extra: s.ProbeConfig, value: unknown, key: string): string | undefined {
  const { amount_minor, exponent } = dict(value);
  if (numeric(amount_minor) && precision(exponent))
    return fixed(Number(amount_minor) / 10 ** exponent, exponent);
  const [raw, places] = [extra[key], extra.decimal_places];
  if (numeric(raw) && typeof places === "boolean")
    throw new TypeError("invalid currency precision");
  return numeric(raw) && precision(places) ? fixed(Number(raw) / 10 ** places, places) : undefined;
}

function spendNote(extra: s.ProbeConfig, spend: s.ProbeConfig): string | undefined {
  const amounts: string[] = [];
  for (const [label, key] of [
    ["used", "used_credits"],
    ["limit", "monthly_limit"],
  ] as const) {
    const value = amount(extra, spend[label], key);
    if (value !== undefined) amounts.push(`${label} ${value}`);
  }
  if (!amounts.length) return undefined;
  const currency = s.truthy(extra.currency) ? extra.currency : spend.currency;
  return `${s.textOr(currency, "currency unspecified")}: ${amounts.join(", ")}`;
}

function bodyResult(body: unknown, now: s.ProbeNow): s.ProbeSampleOutcome {
  if (!s.isRecord(body)) return s.unverified("usage request failed");
  const active = [
    standardWindow(body.five_hour, "5h", now),
    standardWindow(body.seven_day, "7d", now),
  ].filter((w) => w !== undefined);
  const [extra, spend] = [dict(body.extra_usage), dict(body.spend)];
  const enabled = extra.is_enabled === true || spend.enabled === true;
  const usage = s.usageSample(active, now.ms);
  const windows = [...(usage.windows ?? [])];
  if (enabled) {
    const informational = s.isRecord(body.five_hour) || s.isRecord(body.seven_day);
    const pct = finite(extra.utilization) ? extra.utilization : spend.percent;
    const caps = [spendWindow("monthly", pct, extra.spend_limit_reached === true, informational)];
    for (const name of ["daily", "weekly"]) {
      const sub = dict(extra[name]);
      caps.push(
        spendWindow(name, sub.utilization, sub.spend_limit_reached === true, informational),
      );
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

function stale(
  reason: string,
  result: s.ProbeConfig | undefined,
  fetched: number,
): s.ProbeSampleOutcome {
  if (!result) return s.unverified(reason);
  const { used_percent, window } = result;
  const pct =
    finite(used_percent) && ["monthly", "daily", "weekly"].includes(String(window))
      ? floatRepr(used_percent)
      : s.pyText(used_percent);
  const last = `${pct}% of ${s.pyText(window)} at ${clock(fetched * 1000)}`;
  return { ok: false, error: `unverified (${reason}); last known ${last}` };
}

export function probeClaude(
  cfg: s.ProbeConfig,
  now: s.ProbeNow,
  context: s.ProbeSamplerContext,
  options: Options = {},
): s.ProbeSampleOutcome {
  const env = options.env ?? process.env;
  const fallback = s.textOr(env.CLAUDE_CONFIG_DIR, "~/.claude");
  const setting =
    typeof cfg.config_dir === "string" ? s.textOr(cfg.config_dir, fallback) : fallback;
  const dir = s.expandHome(setting, env);
  const token = tokenOf(readRecord(`${dir}/.credentials.json`));
  if (token === undefined || token === "") return s.unverified(`no OAuth credentials in ${dir}`);
  if (NON_HEADER.test(token)) return deferNow("Claude OAuth credential needs Python");
  if (Number.isNaN(s.utcEpoch(now.ms))) return deferNow("Claude usage clock outside UTC range");
  const key = createHash("sha256").update(resolve(dir), "utf8").digest("hex").slice(0, 16);
  const path = context.cacheDir ? join(context.cacheDir, `claude-${key}.json`) : undefined;
  return cachedUsage(path, now, context, token, () => requestUsage(env, token, options));
}

function activeCache(raw: unknown, now: s.ProbeNow): boolean {
  const windows = s.isList(raw) ? raw.filter(s.isRecord) : [];
  const active = (w: s.ProbeConfig) => (s.sampleTime(w.resets_at, now) ?? Infinity) > now.ms;
  return windows.length > 0 && windows.every(active);
}

function reflected(value: unknown, token: string): boolean {
  if (typeof value === "string") return value.includes(token);
  if (s.isList(value)) return value.some((v) => reflected(v, token));
  return (
    s.isRecord(value) &&
    Object.entries(value).some(([key, v]) => key.includes(token) || reflected(v, token))
  );
}

function readCache(path: string | undefined, token: string) {
  const entry = path === undefined ? {} : readRecord(path);
  if (
    Object.keys(entry).some((key) => !["result", "fetched_at", "backoff_until"].includes(key)) ||
    (entry.result !== undefined &&
      (!s.isRecord(entry.result) ||
        !s.isList(entry.result.windows) ||
        !numeric(entry.fetched_at) ||
        reflected(entry.result, token))) ||
    (entry.backoff_until !== undefined && !numeric(entry.backoff_until))
  )
    deferNow("Claude usage cache schema needs Python");
  const fetched = numeric(entry.fetched_at) ? Number(entry.fetched_at) : NaN;
  const result = s.isRecord(entry.result) && finite(fetched) ? entry.result : undefined;
  if (result && Number.isNaN(s.utcEpoch(fetched * 1000)))
    deferNow("Claude cache fetch time outside UTC range");
  return { entry, result, fetched };
}

function cachedUsage(
  path: string | undefined,
  now: s.ProbeNow,
  context: s.ProbeSamplerContext,
  token: string,
  request: () => Reply | undefined,
): s.ProbeSampleOutcome {
  const { entry, result, fetched } = readCache(path, token);
  const ts = epochSeconds(now);
  if (
    result &&
    !context.fresh &&
    ts >= fetched &&
    ts - fetched < context.cacheTtl &&
    activeCache(result.windows, now)
  )
    return { ok: true, result };
  const backoff = numeric(entry.backoff_until) ? Number(entry.backoff_until) : 0;
  if (Number.isNaN(s.utcEpoch(backoff * 1000)))
    deferNow("Claude usage cache timestamp outside UTC range");
  if (ts < backoff)
    return stale(`HTTP 429, backing off until ${clock(backoff * 1000)}`, result, fetched);
  // Admit the largest possible Retry-After before starting a charged request.
  if (Number.isNaN(s.utcEpoch((ts + 86400) * 1000)))
    deferNow("Claude usage clock outside UTC range");
  const reply = request();
  if (reply === undefined) deferNow("Claude usage transport needs Python");
  return settle(reply, now, path, { entry, result, fetched }, token);
}

function settle(
  reply: Reply,
  now: s.ProbeNow,
  path: string | undefined,
  cache: ReturnType<typeof readCache>,
  token: string,
): s.ProbeSampleOutcome {
  const { entry, result, fetched } = cache;
  const ts = epochSeconds(now);
  // From this point even unexpected decoding or formatting errors must settle locally.
  try {
    const unverified = (reason: string) => stale(reason, result, fetched);
    if (reply.status === 429) {
      const until = ts + retrySeconds(reply.retryAfter, ts);
      const out = unverified(`HTTP 429, backing off until ${clock(until * 1000)}`);
      saveCache(path, { ...entry, backoff_until: until });
      return out;
    }
    if (Number.isInteger(reply.status) && reply.status >= 300 && reply.status <= 599)
      return unverified(`HTTP ${reply.status}`);
    if (
      !(Number.isInteger(reply.status) && reply.status >= 200 && reply.status < 300) ||
      reply.body === undefined
    )
      return unverified("usage request failed");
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
