// The service's own conditional reads. `ForgeClient` is the shared gateway, but it does not
// compile to the native binary without copy divergences.
import { spawnSync } from "node:child_process";

import type { Env } from "./store.ts";

type Reply = { status: number; etag: string; body: string };
/** Answers 200, 304 and 404; anything else throws. */
export type Get = (path: string, etag: string) => Promise<Reply>;

const REQUEST_MS = 15_000;

function githubToken(env: Env): string {
  const set = env["GH_TOKEN"] ?? env["GITHUB_TOKEN"] ?? "";
  if (set !== "") return set;
  const run = spawnSync("gh", ["auth", "token", "--hostname", "github.com"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  return run.status === 0 ? run.stdout.trim() : "";
}

/** `api` is empty for the public GitHub API. The token is read again after a 401. */
export function githubGet(env: Env, api: string): Get {
  let token = "";
  return async (path, etag) => {
    if (token === "") token = githubToken(env);
    if (token === "")
      throw new Error(
        "no GitHub token; action: run gh auth login, or set GH_TOKEN for the service",
      );
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      // GitHub rejects a request without one.
      "user-agent": "agent-orchestration-queue-watch",
    };
    if (etag !== "") headers["if-none-match"] = etag;
    // A hung read would stop every check.
    const signal = AbortSignal.timeout(REQUEST_MS);
    const url = `${api === "" ? "https://api.github.com" : api}${path}`;
    const response = await fetch(url, { headers, signal });
    const body = await response.text();
    if (response.status === 401) token = "";
    if (![200, 304, 404].includes(response.status))
      throw new Error(`HTTP ${response.status} for GET ${path}`);
    return { status: response.status, etag: response.headers.get("etag") ?? "", body };
  };
}
