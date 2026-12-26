// Pre-write checks, repo resolution, and gate recording for plain `orch.py defer`.
import { lstatSync, readFileSync } from "node:fs";

import { isDict, pyJsonLoads } from "../commands/landing/forge/py-json.ts";
import { nodeStateFiles } from "../commands/landing/forge/state-files.ts";
import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import { gateLabel, gateRepoLabel, instant, validEntry } from "../commands/ledger/gate-rows.ts";
import { itemRepo } from "../commands/ledger/log-repo.ts";
import { deferralReason } from "../commands/review/node-round-helpers.ts";
import type { YamlMap } from "../core/yaml.ts";
import {
  checkDeferWriter,
  deferGatePorts,
  parseGateStamp,
  recordGate,
  type Gate,
} from "./defer-gate-ports.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export function gateRepo(assets: YamlMap | null, env: RoutingEnv): string {
  const aliases = repoAliases(assets ?? new Map());
  return (
    itemRepo({ cwd: env.cwd, env: env.env }, (g) => aliasRepo(g, aliases) ?? g) ??
    deferNow("repo name")
  );
}

type Target = {
  ledger: string;
  assets: { map: YamlMap; text: string };
  env: RoutingEnv;
  ref: string;
  repo: string;
};

export function precheckGate(t: Target): void {
  checkDeferWriter(t.ledger, t.assets, t.env);
  gateLabel(t.ref);
  gateRepoLabel(t.repo);
  const index = `${nodeStateFiles(t.env.cwd).realpath(t.ledger)}.gates.json`;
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
  t: Target,
  stamp: string,
  digest: string,
  notes: string[],
): void {
  const ports = deferGatePorts(t.ledger, t.assets, t.env, notes);
  const now = parseGateStamp(stamp);
  const base = {
    label: t.ref,
    repo: () => t.repo,
    now: () => now,
    inputs: () => null,
    inputDigest: digest,
    retryAfter: null,
    grants: new Map(),
  };
  recordGate(ports, { ...base, gate: "defer-work" } satisfies Gate, null);
  recordGate(ports, { ...base, gate: "defer" } satisfies Gate, { reason: "usable-selection" });
}

export const isSharedDefer = (e: unknown): string | undefined =>
  deferralReason(e) ??
  (e instanceof Error && e.constructor.name === "Deferral" ? e.message : undefined);
