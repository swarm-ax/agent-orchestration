import process from "node:process";

import { record } from "../contracts.ts";
import { guardedRequest } from "../rpc-keyed-guard.ts";
import { canForwardToDaemon } from "./proxy.ts";
import type { Send } from "./tools.ts";

export interface DaemonLink {
  enabled: (request: unknown) => Promise<boolean>;
  keyed: (request: unknown) => boolean;
  remote: (raw: string) => Promise<string | undefined>;
}

async function liveLink(): Promise<DaemonLink> {
  const { settings, keyed } = await import("../daemon-rpc.ts");
  return {
    enabled: async (request) => (await settings(false, !guardedRequest(request))).enabled,
    keyed,
    remote: async (raw) => {
      const { remote } = await import("../daemon-checkout.ts");
      return remote(raw);
    },
  };
}

function parse(reply: string): object | undefined {
  try {
    const parsed: unknown = JSON.parse(reply);
    return record(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function daemonSend(
  fallback: Send,
  link: () => Promise<DaemonLink> = liveLink,
  env: NodeJS.ProcessEnv = process.env,
): Send {
  let ready: Promise<DaemonLink | undefined> | undefined;
  const open = (request: unknown): Promise<DaemonLink | undefined> =>
    (ready ??= link().then(async (found) => ((await found.enabled(request)) ? found : undefined)));
  return async (request) => {
    if (!canForwardToDaemon(request, env)) return fallback(request);
    const found = await open(request).catch(() => undefined);
    const safe = record(request) && (request.method === "query" || found?.keyed(request) === true);
    if (found !== undefined && safe) {
      const reply = await found.remote(JSON.stringify(request)).catch(() => undefined);
      const parsed = reply === undefined ? undefined : parse(reply);
      if (parsed !== undefined) return parsed;
    }
    return fallback(request);
  };
}
