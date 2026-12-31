// Conditional reads through `gh api`: gh authenticates itself, so this process never obtains, holds
// or forwards a token, and nothing that GitHub or gh writes reaches an error text.
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import process from "node:process";

import { codeOf } from "../installer/files.ts";
import { signalGroup } from "../lifecycle-supervisor.ts";
import { pythonRegex } from "../parity/regex.ts";

type Env = Readonly<Record<string, string | undefined>>;
type Headers = ReadonlyMap<string, string>;
export type Reply = {
  /** 200, 304 or 4xx for a complete answer. 0 for a failed check: the caller keeps its ETag. */
  status: number;
  /** Of a 200 or a 304, for the next read. */
  etag: string;
  /** The JSON object or array of a 200. */
  body: string;
  /** Fixed text, safe to log; empty for 200, 304 and 404. */
  error: string;
  /** Set, also on a 200, when no other request should follow for this long. */
  pauseMs: number | undefined;
};
/**
 * A process that gh leaves behind can hold the pipe of a request that already ended here. It gets no
 * signal, and it keeps the event loop alive, so the entry point that uses this must call
 * `process.exit` once its own work is done.
 */
export type Transport = {
  /** Never rejects, and never returns part of an answer. */
  get: (path: string, etag: string) => Promise<Reply>;
  /** Ends every request in flight; does nothing to one that already ended. */
  cancel: () => void;
};

const REQUEST_MS = 15_000;
/** Far above a page of 100 pull requests with the longest descriptions. */
const MAX_BYTES = 32 * 1024 * 1024;
/** What is read of an answer that was abandoned: far more than its headers. */
const MAX_ABANDONED_BYTES = 64 * 1024;
const MIN_LIMIT_MS = 60_000;
/** Longer waits are asked for again: a timer cannot hold every number a header can. */
const MAX_PAUSE_MS = 24 * 3_600_000;
const DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);
const HTTP_DATE = pythonRegex(
  String.raw`^[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT\Z`,
);
const STATUS_LINE = pythonRegex(String.raw`^HTTP/[0-9.]+ ([0-9]{3})(?: .*)?\Z`);
const ETAG = pythonRegex(String.raw`^(?:W/)?"[^"\x00-\x20\x7f]*"\Z`);
// gh prefers the tokens over its own login, GH_DEBUG prints requests, and the last two colour the
// headers even in a pipe.
const DROPPED = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_DEBUG",
  "GH_HOST",
  "GH_FORCE_TTY",
  "CLICOLOR_FORCE",
]);

/**
 * Removes inherited tokens from this process too. The launcher does it before the engine starts, and
 * a service unit has to start it without them: /proc keeps the environment a process began with.
 */
export function dropTokens(): void {
  for (const name of DROPPED) delete process.env[name];
}

const failed = (error: string, pauseMs?: number): Reply => ({
  status: 0,
  etag: "",
  body: "",
  error,
  pauseMs,
});

/** How long to wait before any other request: the longest that the answer asks for. */
export function pauseOf(
  status: number,
  headers: Headers,
  body: string,
  now: number,
): number | undefined {
  const after = headers.get("retry-after") ?? "";
  const reset = headers.get("x-ratelimit-reset") ?? "";
  const spent = headers.get("x-ratelimit-remaining") === "0";
  const waits: number[] = [];
  if (DIGITS.test(after)) waits.push(Number(after) * 1000);
  if (HTTP_DATE.test(after)) waits.push(Date.parse(after) - now);
  if (spent && DIGITS.test(reset)) waits.push(Number(reset) * 1000 - now);
  const named = after !== "" || spent || body.toLowerCase().includes("rate limit");
  if (status === 429 || (status === 403 && named)) waits.push(MIN_LIMIT_MS);
  // A date that does not exist is NaN, which is not longer than anything.
  const longest = waits.reduce((most, wait) => (wait > most ? wait : most), 0);
  if (longest > 0) return Math.min(longest, MAX_PAUSE_MS);
  // Without a login every other request would fail too.
  return status === 401 ? 0 : undefined;
}

function isUtf8(bytes: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function isDocument(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null;
  } catch {
    return false;
  }
}

/** gh exits 1 for every status but 2xx; `code` is null when a signal ended it. */
function isUsable(status: number, code: number | null, body: string, sent: string): boolean {
  if (status === 200) return code === 0 && isDocument(body);
  // Without an ETag in the request, the caller has nothing that a 304 could keep.
  return code === 1 && (status === 304 ? sent !== "" && body === "" : isDocument(body));
}

function readHeaders(lines: string[]): Headers {
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  return headers;
}

type Answer = {
  /** 0 without a status line. */
  status: number;
  headers: Headers;
  body: string;
  /** Without it, only the pause means anything. */
  isWhole: boolean;
  pauseMs: number | undefined;
};

/** What `gh api --include` wrote; of headers that were cut, the lines that are whole. */
function readAnswer(bytes: Buffer): Answer {
  const end = bytes.indexOf("\r\n\r\n");
  const stop = end < 0 ? bytes.lastIndexOf("\n") : end;
  const [first = "", ...lines] = bytes.toString("utf8", 0, Math.max(stop, 0)).split("\n");
  const status = Number(STATUS_LINE.exec(first)?.[1] ?? "0");
  const headers = readHeaders(lines);
  const body = end < 0 ? "" : bytes.toString("utf8", end + 4);
  const pauseMs = pauseOf(status, headers, body, Date.now());
  return { status, headers, body, isWhole: end >= 0 && isUtf8(bytes), pauseMs };
}

/** Judges an answer once every writer closed the pipe. `sent` is the ETag of the request. */
function replyOf(bytes: Buffer, code: number | null, path: string, sent: string): Reply {
  if (code === 4)
    return failed(
      "gh has no login of its own (GH_TOKEN is not used); action: run gh auth login",
      0,
    );
  const { status, headers, body, isWhole, pauseMs } = readAnswer(bytes);
  if (status === 0) return failed("gh api got no answer from GitHub", pauseMs);
  const refused = status >= 400 && status < 500;
  if (status !== 200 && status !== 304 && !refused)
    return failed(`HTTP ${status} for GET ${path}`, pauseMs);
  if (!isWhole || !isUsable(status, code, body, sent))
    return failed(`incomplete or unexpected answer (HTTP ${status}) for GET ${path}`, pauseMs);
  const etag = headers.get("etag") ?? "";
  const kept = status === 304 ? sent : "";
  return {
    status,
    etag: refused ? "" : ETAG.test(etag) ? etag : kept,
    body: status === 200 ? body : "",
    error: refused && status !== 404 ? `HTTP ${status} for GET ${path}` : "",
    pauseMs,
  };
}

const TIMED_OUT = "gh api timed out";
const cannotRun = (error: unknown): string =>
  `cannot run gh (${codeOf(error)}); action: check that gh runs with the service's PATH and environment`;

export function ghTransport(env: Env): Transport {
  const clean: Record<string, string> = { GH_PROMPT_DISABLED: "1" };
  for (const [name, value] of Object.entries(env))
    if (value !== undefined && !DROPPED.has(name)) clean[name] = value;
  const inFlight = new Set<() => void>();
  const start = (path: string, etag: string, resolve: (reply: Reply) => void): void => {
    const deadline = performance.now() + REQUEST_MS;
    const args = ["api", "--include", "--method", "GET", "--hostname", "github.com"];
    if (etag !== "") args.push("-H", `If-None-Match: ${etag}`);
    const child = spawn("gh", [...args, path], {
      env: clean,
      stdio: ["ignore", "pipe", "ignore"],
      // Its own group: gh can be a wrapper, and a stop has to end its child too.
      detached: true,
    });
    let chunks: Buffer[] = [];
    let size = 0;
    const settle = (reply: Reply): void => {
      clearTimeout(timer);
      inFlight.delete(stop);
      chunks = [];
      resolve(reply);
    };
    const abandon = (error: string): void => {
      // Once gh has exited, another process group can have its number.
      const runs = child.exitCode === null && child.signalCode === null;
      if (runs && child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
      const read = Buffer.concat(chunks, Math.min(size, MAX_ABANDONED_BYTES));
      settle(failed(error, readAnswer(read).pauseMs));
    };
    const stop = (): void => abandon("stopping");
    const timer = setTimeout(() => abandon(TIMED_OUT), REQUEST_MS);
    inFlight.add(stop);
    child.stdout.on("data", (chunk: Buffer) => {
      if (!inFlight.has(stop)) return;
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_BYTES) abandon(`answer over ${MAX_BYTES} bytes for GET ${path}`);
    });
    child.on("error", (error) => settle(failed(cannotRun(error), 0)));
    // Not "exit": a process that gh started can still be writing then.
    child.on("close", (code) => {
      if (!inFlight.has(stop)) return;
      const reply = replyOf(Buffer.concat(chunks), code, path, etag);
      // The timer is late when something else kept the event loop busy.
      const isLate = reply.status !== 0 && performance.now() >= deadline;
      settle(isLate ? failed(TIMED_OUT, reply.pauseMs) : reply);
    });
  };
  return {
    cancel: () => {
      for (const stop of inFlight) stop();
    },
    get: (path, etag) =>
      new Promise<Reply>((resolve) => {
        try {
          start(path, etag, resolve);
        } catch (error) {
          resolve(failed(cannotRun(error), 0));
        }
      }),
  };
}
