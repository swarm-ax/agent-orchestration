// Conditional reads through `gh api`: gh authenticates itself, so this process never obtains, holds
// or forwards a token, and nothing gh prints on stderr is read.
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import process from "node:process";

import { signalGroup } from "../lifecycle-supervisor.ts";

type Env = Readonly<Record<string, string | undefined>>;
/** `error` is fixed text, safe to log; `pauseMs` is set when no other request should follow. */
type Reply = {
  status: number;
  etag: string;
  body: string;
  error: string;
  pauseMs: number | undefined;
};
export type Transport = {
  /** Never rejects. Status 0 means GitHub gave no answer. */
  get: (path: string, etag: string) => Promise<Reply>;
  /** Ends the requests in flight; does nothing when there is none. */
  cancel: () => void;
};

const REQUEST_MS = 15_000;
const HOUR_MS = 3_600_000;
const MIN_LIMIT_MS = 60_000;
// gh prefers these over its own login; GH_DEBUG prints requests.
const DROPPED = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_DEBUG",
  "GH_HOST",
]);

const failed = (error: string, pauseMs?: number): Reply => ({
  status: 0,
  etag: "",
  body: "",
  error,
  pauseMs,
});

/**
 * Removes inherited tokens from this process too. The launcher does it before the engine starts, and
 * a service unit has to start it without them: /proc keeps the environment a process began with.
 */
export function dropTokens(): void {
  for (const name of DROPPED) delete process.env[name];
}

/** How long GitHub asks to wait, or `undefined` when this is not a rate limit. */
function rateLimitMs(headers: Map<string, string>, body: string): number | undefined {
  const after = Number(headers.get("retry-after") ?? "");
  if (after > 0) return Math.min(after * 1000, HOUR_MS);
  if (headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(headers.get("x-ratelimit-reset") ?? "") * 1000 - Date.now();
    return reset > MIN_LIMIT_MS ? Math.min(reset, HOUR_MS) : MIN_LIMIT_MS;
  }
  return body.toLowerCase().includes("rate limit") ? MIN_LIMIT_MS : undefined;
}

/** Reads `gh api --include` output. gh exits 1 on a 304, so the status line decides, not the code. */
function parseReply(text: string, path: string): Reply {
  const end = text.indexOf("\r\n\r\n");
  const [first = "", ...lines] = (end < 0 ? "" : text.slice(0, end)).split("\n");
  const status = Number(first.split(" ")[1] ?? "");
  if (!first.startsWith("HTTP/") || !Number.isInteger(status))
    return failed("gh api got no answer from GitHub");
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  const body = text.slice(end + 4);
  const known = status === 200 || status === 304 || status === 404;
  let limited = status === 403 || status === 429 ? rateLimitMs(headers, body) : undefined;
  if (status === 429) limited = Math.max(limited ?? 0, MIN_LIMIT_MS);
  return {
    status,
    etag: headers.get("etag") ?? "",
    body,
    error: known ? "" : `HTTP ${status} for GET ${path}`,
    pauseMs: status === 401 ? 0 : limited,
  };
}

export function ghTransport(env: Env): Transport {
  const clean: Record<string, string> = { GH_PROMPT_DISABLED: "1" };
  for (const [name, value] of Object.entries(env))
    if (value !== undefined && !DROPPED.has(name)) clean[name] = value;
  const inFlight = new Set<() => void>();
  return {
    cancel: () => {
      for (const stop of inFlight) stop();
    },
    get: (path, etag) =>
      new Promise<Reply>((resolve) => {
        const args = ["api", "--include", "--method", "GET", "--hostname", "github.com"];
        if (etag !== "") args.push("-H", `If-None-Match: ${etag}`);
        const child = spawn("gh", [...args, path], {
          env: clean,
          stdio: ["ignore", "pipe", "ignore"],
          // Its own group: gh can be a wrapper whose child would keep the pipe open.
          detached: true,
        });
        const chunks: Buffer[] = [];
        const settle = (reply: Reply): void => {
          clearTimeout(timer);
          inFlight.delete(stop);
          resolve(reply);
        };
        const abandon = (error: string): void => {
          // Once gh has exited, another process group can have its number.
          const runs = child.exitCode === null && child.signalCode === null;
          if (runs && child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
          settle(failed(error));
        };
        const stop = (): void => abandon("stopping");
        const timer = setTimeout(() => abandon("gh api timed out"), REQUEST_MS);
        inFlight.add(stop);
        child.stdout.on("data", (chunk: Buffer) => void chunks.push(chunk));
        child.on("error", () => {
          settle(failed("cannot run gh; action: put the GitHub CLI on the service's PATH", 0));
        });
        child.on("close", (code) => {
          settle(
            code === 4
              ? failed(
                  "gh has no login of its own (GH_TOKEN is not used); action: run gh auth login",
                  0,
                )
              : parseReply(Buffer.concat(chunks).toString("utf8"), path),
          );
        });
      }),
  };
}
