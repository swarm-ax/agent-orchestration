import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { isAbsolute, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import * as s from "./probe-sampler-common.ts";
const URL = "https://api.anthropic.com/api/oauth/usage";
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);
const HTTP_ZONE = pythonRegex(String.raw`(?:GMT|UT|UTC|[ECMP][SD]T|[+-]\d{4})\Z`, "i");

export type Reply = { status: number; body?: unknown; retryAfter?: string };
export type Options = {
  env?: s.Env;
  request?: (url: string, headers: Record<string, string>) => Reply;
};
export function decodeJson(bytes: Buffer): unknown {
  try {
    return s.readJson(UTF8.decode(bytes));
  } catch {
    return undefined;
  }
}

function findCurl(env: s.Env): string {
  for (const dir of (env.PATH ?? "").split(":")) {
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

function requestWithCurl(env: s.Env, headers: Record<string, string>): Reply | undefined {
  // -q disables curlrc; the Authorization header goes through stdin.
  const args = ["-qs", "-m", "15", "-H", "@-", "-w", "\n%{http_code} %{header_json}", URL];
  const executable = findCurl(env);
  let result;
  try {
    result = spawnSync(executable, args, {
      env,
      input: Object.entries(headers)
        .map(([key, value]) => `${key}: ${value}\n`)
        .join(""),
      timeout: 16_000,
      killSignal: "SIGKILL",
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    // Invalid spawn arguments prevent creation of the child.
    return undefined;
  }
  if (result.error && !result.pid) return undefined;
  if (result.status !== 0) return { status: 0 };
  // curl may emit one header per line. Only the write-out prefix starts
  // with an HTTP code. Newlines inside header values are JSON escapes.
  let end = result.stdout.lastIndexOf(10);
  while (end > 0 && result.stdout[end + 1] === 34) end = result.stdout.lastIndexOf(10, end - 1);
  if (end < 0 || result.stdout[end + 4] !== 32) return { status: 0 };
  const code = result.stdout.subarray(end + 1, end + 4).toString("utf8");
  const status = DIGITS.test(code) ? Number(code) : 0;
  if (status < 200 || status > 599) return { status: 0 };
  if (status < 300) return { status, body: decodeJson(result.stdout.subarray(0, end)) };
  if (status !== 429) return { status };
  const headersOut = decodeJson(result.stdout.subarray(end + 5));
  if (!s.isRecord(headersOut)) return { status };
  const retry = headersOut["retry-after"];
  return { status, retryAfter: s.isList(retry) && typeof retry[0] === "string" ? retry[0] : "" };
}

export function retrySeconds(value: string | undefined, ts: number): number {
  const text = s.strip(value ?? "");
  if (DIGITS.test(text)) return text.length > 4300 ? 600 : Math.min(Number(text), 86_400);
  const at = text.includes(":") ? Date.parse(HTTP_ZONE.test(text) ? text : `${text} GMT`) : NaN;
  if (Number.isNaN(s.utcEpoch(at))) return 600;
  return Math.min(Math.max(0, Math.trunc(at / 1000 - ts)), 86_400);
}

export function requestUsage(env: s.Env, token: string, options: Options): Reply | undefined {
  const headers = {
    Authorization: `Bearer ${token}`,
    "anthropic-beta": "oauth-2025-04-20",
    Accept: "application/json",
  };
  if (!options.request) return requestWithCurl(env, headers);
  try {
    return options.request(URL, headers);
  } catch {
    return { status: 0 };
  }
}
