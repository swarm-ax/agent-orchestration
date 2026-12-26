import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { strip } from "../../core/yaml.ts";
import { replaceFile } from "../../installer/files.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { floatRepr } from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";
import * as s from "./probe-sampler-common.ts";

const URL = "https://api.anthropic.com/api/oauth/usage";
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);
const DECIMAL = pythonRegex(
  String.raw`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?\Z`,
);
const UNDERSCORE = pythonRegex(String.raw`(?<=[0-9])_(?=[0-9])`, "g");
const NON_HEADER = pythonRegex(String.raw`[^\x20-\x7e]`);
const WEEK_DATE = pythonRegex(String.raw`^\d{4}-?W\d{2}`);
const HTTP_ZONE = pythonRegex(String.raw`(?:GMT|UT|UTC|[ECMP][SD]T|[+-]\d{4})\Z`, "i");

type Reply = { status: number; body?: unknown; retryAfter?: string };
type Options = {
  env?: s.Env;
  request?: (url: string, headers: Record<string, string>) => Reply;
};
type Window = s.UsageWindow & { informational?: true; status?: "exhausted"; observed_at?: string };

const dict = (value: unknown): s.ProbeConfig => (s.isRecord(value) ? value : {});
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const numeric = (value: unknown): value is number | boolean =>
  finite(value) || typeof value === "boolean";

function decodeJson(bytes: Buffer): unknown {
  try {
    return s.readJson(UTF8.decode(bytes));
  } catch {
    return undefined;
  }
}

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

function saveCache(path: string | undefined, entry: object): void {
  if (path === undefined) return;
  const dir = dirname(path);
  try {
    fs.mkdirSync(dir, { recursive: true });
    replaceFile(dir, basename(path), JSON.stringify(entry));
  } catch {
    // An unwritable cache does not invalidate a quota reading.
  }
}

function findCurl(env: s.Env): string {
  for (const dir of (env.PATH ?? "/bin:/usr/bin").split(":")) {
    if (!isAbsolute(dir)) continue;
    const executable = join(dir, "curl");
    try {
      fs.accessSync(executable, fs.constants.X_OK);
      if (fs.statSync(executable).isFile()) return executable;
    } catch {
      // Keep looking in the remaining absolute PATH entries.
    }
  }
  return deferNow("Claude usage transport needs Python");
}

function requestWithCurl(env: s.Env, headers: Record<string, string>): Reply {
  // -q disables curlrc; the Authorization header goes through stdin.
  const args = ["-qs", "-m", "15", "-H", "@-", "-w", "\n%{http_code} %{header_json}", URL];
  const result = spawnSync(findCurl(env), args, {
    env,
    input: Object.entries(headers)
      .map(([key, value]) => `${key}: ${value}\n`)
      .join(""),
    timeout: 16_000,
    killSignal: "SIGKILL",
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.status !== 0) return { status: 0 };
  const end = result.stdout.lastIndexOf(10);
  const status = Number(result.stdout.subarray(end + 1, end + 4).toString("ascii"));
  if (!(status >= 200 && status <= 599) || (status >= 300 && status < 400))
    return deferNow("Claude usage response needs Python transport");
  if (status < 300) return { status, body: decodeJson(result.stdout.subarray(0, end)) };
  if (status !== 429) return { status };
  const headersOut = decodeJson(result.stdout.subarray(end + 5));
  if (!s.isRecord(headersOut)) deferNow("Claude usage headers need Python transport");
  const retry = headersOut["retry-after"];
  return { status, retryAfter: s.isList(retry) ? s.textOr(retry[0]) : "" };
}

function resetTime(value: unknown, now: s.ProbeNow): number | undefined {
  if (typeof value === "string" && WEEK_DATE.test(strip(value)))
    return deferNow("Claude usage ISO week date needs Python");
  return s.sampleTime(value, now);
}

function clock(ms: number): string {
  if (Number.isNaN(s.utcEpoch(ms))) deferNow("Claude usage cache timestamp outside UTC range");
  return `${s.utcSeconds(ms).slice(11, 16)}Z`;
}

function retrySeconds(value: string | undefined, now: s.ProbeNow): number {
  const text = strip(value ?? "");
  if (DIGITS.test(text)) return Math.min(Number(text), 86_400);
  const at = text.includes(":") ? Date.parse(HTTP_ZONE.test(text) ? text : `${text} GMT`) : NaN;
  if (Number.isNaN(s.utcEpoch(at))) return 600;
  return Math.min(Math.max(0, Math.trunc((at - now.ms) / 1000)), 86_400);
}

function standardWindow(value: unknown, window: string, now: s.ProbeNow): Window | undefined {
  if (!s.isRecord(value) || value.utilization === undefined || value.utilization === null)
    return undefined;
  const reset = resetTime(value.resets_at, now);
  if (Number.isNaN(reset) || (reset !== undefined && reset <= now.ms)) return undefined;
  const raw = value.utilization;
  const text = typeof raw === "string" ? strip(raw).replace(UNDERSCORE, "") : "";
  const pct = numeric(raw) ? Number(raw) : DECIMAL.test(text) ? Number(text) : NaN;
  if (!finite(pct)) deferNow("Claude usage utilization needs Python");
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
  if (abs >= 1e21) deferNow("Claude spend amount needs Python");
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
    deferNow("Claude currency precision needs Python");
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
  if (!s.isRecord(body)) return deferNow("Claude usage response needs a mapping");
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
  return cachedUsage(path, now, context, () => {
    const headers = {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      Accept: "application/json",
    };
    return options.request ? options.request(URL, headers) : requestWithCurl(env, headers);
  });
}

function activeCache(raw: unknown, now: s.ProbeNow): boolean {
  const windows = s.isList(raw) ? raw.filter(s.isRecord) : [];
  const active = (w: s.ProbeConfig) => (resetTime(w.resets_at, now) ?? Infinity) > now.ms;
  return windows.length > 0 && windows.every(active);
}

function cachedUsage(
  path: string | undefined,
  now: s.ProbeNow,
  context: s.ProbeSamplerContext,
  request: () => Reply,
): s.ProbeSampleOutcome {
  const entry = path === undefined ? {} : readRecord(path);
  const fetched = numeric(entry.fetched_at) ? Number(entry.fetched_at) : NaN;
  const result = s.isRecord(entry.result) && finite(fetched) ? entry.result : undefined;
  if (result && Number.isNaN(s.utcEpoch(fetched * 1000)))
    deferNow("Claude cache fetch time outside UTC range");
  const ts = now.ms / 1000;
  if (
    result &&
    !context.fresh &&
    ts >= fetched &&
    ts - fetched < context.cacheTtl &&
    activeCache(result.windows, now)
  )
    return { ok: true, result };
  const backoff = numeric(entry.backoff_until) ? Number(entry.backoff_until) : 0;
  if (ts < backoff)
    return stale(`HTTP 429, backing off until ${clock(backoff * 1000)}`, result, fetched);
  const reply = request();
  const unverified = (reason: string) => stale(reason, result, fetched);
  if (reply.status === 429) {
    const until = ts + retrySeconds(reply.retryAfter, now);
    const out = unverified(`HTTP 429, backing off until ${clock(until * 1000)}`);
    saveCache(path, { ...entry, backoff_until: until });
    return out;
  }
  if (reply.status >= 300) return unverified(`HTTP ${reply.status}`);
  if (reply.status === 0 || reply.body === undefined) return unverified("usage request failed");
  const out = bodyResult(reply.body, now);
  if (out.ok) saveCache(path, { result: out.result, fetched_at: ts, backoff_until: 0 });
  return out;
}
