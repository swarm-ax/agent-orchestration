// Pre-write checks, repo resolution, and gate recording for plain `orch.py defer`.
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { isDict, pyJsonLoads } from "../commands/landing/forge/py-json.ts";
import { gateLabel, gateRepoLabel, instant, validEntry } from "../commands/ledger/gate-rows.ts";
import { itemRepo } from "../commands/ledger/log-repo.ts";
import { deferralReason, installedVersion } from "../commands/review/node-round-helpers.ts";
import {
  aliasRepo,
  nodeGatePorts,
  parseStamp,
  recordGate,
  repoAliases,
  reviewWriter,
  type Gate,
} from "../commands/review/node-round-io.ts";
import type { YamlMap } from "../core/yaml.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export function gateRepo(assets: YamlMap | null, env: RoutingEnv): string {
  const aliases = repoAliases(assets ?? new Map());
  return (
    itemRepo({ cwd: env.cwd, env: env.env }, (g) => aliasRepo(g, aliases) ?? g) ??
    deferNow("repo name")
  );
}

export function precheckGate(
  ledger: string,
  assets: { map: YamlMap; text: string },
  env: RoutingEnv,
  ref: string,
  repo: string,
): void {
  reviewWriter(ledger, assets, { env: env.env, skillVersion: installedVersion() }).check();
  gateLabel(ref);
  gateRepoLabel(repo);
  const full = resolve(env.cwd, ledger);
  const parent = dirname(full);
  if (statSync(parent, { throwIfNoEntry: false })?.isDirectory() !== true) return;
  const index = `${join(realpathSync.native(parent), basename(full))}.gates.json`;
  const info = lstatSync(index, { throwIfNoEntry: false });
  if (info === undefined) return;
  if (!info.isFile()) deferNow("gate index is not a plain file");
  let loaded: unknown;
  try {
    loaded = pyJsonLoads(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(index)),
    );
  } catch {
    return;
  }
  if (!isDict(loaded as never)) return;
  for (const [k, v] of loaded as Map<string, unknown>) {
    if (!validEntry(k, v as never)) continue;
    const retry = (v as Map<string, unknown>).get("retry_after") ?? null;
    if (retry !== null && typeof retry !== "string") deferNow("retry_after needs str()");
    instant(retry);
  }
}

export function recordDeferRefusal(
  ledger: string,
  assets: { map: YamlMap; text: string },
  env: RoutingEnv,
  ref: string,
  repo: string,
  stamp: string,
  digest: string,
  notes: string[],
): void {
  const ports = nodeGatePorts(ledger, assets, env.env, env.cwd, (line) => notes.push(line));
  const now = parseStamp(stamp);
  const gate = (name: string): Gate => ({
    gate: name,
    label: ref,
    repo: () => repo,
    now: () => now,
    inputs: () => null,
    inputDigest: digest,
    retryAfter: null,
    grants: new Map(),
  });
  recordGate(ports, gate("defer-work"), null);
  recordGate(ports, gate("defer"), { reason: "usable-selection" });
}

export const isSharedDefer = (e: unknown): string | undefined =>
  deferralReason(e) ??
  (e instanceof Error && e.constructor.name === "Deferral" ? e.message : undefined);
