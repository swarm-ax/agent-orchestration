// What the follow-up and the gate of a quota hold record about the call. Reads only.
import { resolve } from "node:path";
import process from "node:process";

import { parseAssets } from "../core/assets.ts";
import type { YamlMap } from "../core/yaml.ts";
import { requestDigest } from "./defer-gate-digest.ts";
import { repoNamer, requireRoot } from "./record-identity.ts";
import type { ReviewerCall } from "./reviewer-select.ts";
import type { SelectHost } from "./select-host.ts";
import { conflictDefer, deferNow, type RoutingEnv } from "./types.ts";

export type HoldInputs = {
  assets: { map: YamlMap; text: string };
  repo: string;
  inputDigest: string;
};

/** The assets as written: a gate digest never sees the aliases of the current harness. */
export function assetsOf(host: SelectHost, env: RoutingEnv): HoldInputs["assets"] {
  const path = resolve(env.cwd, env.assetsPath);
  const file = host.journal.readFile(path);
  if (file.kind !== "file") return conflictDefer("the host changed meanwhile");
  const text = file.bytes.toString("utf8");
  const loaded = parseAssets(text, path, undefined, true);
  if (!loaded.ok || loaded.assets.has("harnesses")) return deferNow("harness settings need Python");
  return { map: loaded.assets, text };
}

export function holdInputs(call: ReviewerCall, host: SelectHost, env: RoutingEnv): HoldInputs {
  if (env.env.TZ !== process.env.TZ) deferNow("the time zone needs Python");
  const where = { cwd: resolve(env.cwd, call.repoDir), env: env.env };
  if (call.repoDir !== "") requireRoot(where);
  const repo = repoNamer(host.assets, where)("");
  const assets = assetsOf(host, env);
  const request = new Map<string, unknown>([
    ["role", call.role || null],
    ["complexity", call.complexity],
    ["risk", call.risk],
    ["available", (call.discovery ?? call.available).join(",")],
    ["implementer", call.implementer || null],
    ["ui", false],
    ["fail_on_low", false],
    ["exclude_provider", call.excluded.length > 0 ? [...call.excluded] : null],
  ]);
  const inputDigest = requestDigest(request, assets.map, host.catalog, true);
  return { assets, repo, inputDigest };
}
