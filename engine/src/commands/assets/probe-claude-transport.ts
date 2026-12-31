import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { isAbsolute, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { isDict, pyJsonLoads, PyFloat, PyInt, type PyJson } from "../landing/forge/py-json.ts";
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

// JSON.parse erases the difference between 2 and 2.0. Python accepts only
// integer precision fields. Keep that distinction at the wire boundary.
function usageValue(value: PyJson, key: string): unknown {
  if (value instanceof PyFloat) {
    if (key === "decimal_places" || key === "exponent") return null;
    return value.value;
  }
  if (value instanceof PyInt) {
    const n = Number(value.value);
    if (!Number.isFinite(n)) throw new RangeError("usage integer overflow");
    return n;
  }
  // No usage field is a list, so a list stays opaque.
  if (!isDict(value)) return value;
  const fields: [string, unknown][] = [];
  value.forEach((v, k) => fields.push([k, usageValue(v, k)]));
  return Object.fromEntries(fields);
}

function decodeUsage(bytes: Buffer): unknown {
  try {
    return usageValue(pyJsonLoads(UTF8.decode(bytes), false, true), "");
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
  // The body and headers are untrusted and curl spreads header_json over several lines.
  // A mark unknown to the server delimits the write-out and proves it arrived complete.
  const mark = `ao-${randomUUID()}`;
  const writeOut = `\n${mark} %{http_code} %{header_json}${mark}`;
  // -q disables curlrc; the Authorization header goes through stdin.
  const args = ["-qs", "-m", "15", "-H", "@-", "-w", writeOut, URL];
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
  const out = result.stdout;
  const open = `\n${mark} `;
  const start = out.indexOf(open);
  const at = start + open.length;
  const end = out.indexOf(mark, at);
  if (start < 0 || end < 0) return { status: 0 };
  const status = Number(out.subarray(at, at + 3).toString("utf8"));
  // Like urllib, a status and its headers stand even when the error body is cut
  // short (exit 18) or times out (exit 28). A successful body must be complete.
  if (status < 300)
    return result.status === 0
      ? { status, body: decodeUsage(out.subarray(0, start)) }
      : { status: 0 };
  const headersOut = decodeJson(out.subarray(at + 4, end));
  const retry = s.isRecord(headersOut) ? headersOut["retry-after"] : undefined;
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
