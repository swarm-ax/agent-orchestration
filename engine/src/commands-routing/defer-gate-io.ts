// Pre-write checks, repo resolution, and gate recording for plain `orch.py defer`.
import { lstatSync, readFileSync } from "node:fs";

import { isDict, pyJsonLoads, type PyJson } from "../commands/landing/forge/py-json.ts";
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

export { precheckStrictGateIndex } from "../commands/ledger/gate-state.ts";
export {
  deferGatePorts,
  parseGateStamp,
  recordGate,
  GATE_RECORD_WARNING,
} from "./defer-gate-ports.ts";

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

export function precheckGate(t: Target, stamp: string): { stamp: string; micros: number } {
  const now = parseGateStamp(stamp);
  checkDeferWriter(t.ledger, t.assets, t.env);
  gateLabel(t.ref);
  gateRepoLabel(t.repo);
  const index = `${nodeStateFiles(t.env.cwd).realpath(t.ledger)}.gates.json`;
  const info = lstatSync(index, { throwIfNoEntry: false });
  if (info === undefined) return now;
  if (!info.isFile()) deferNow("gate index is not a plain file");
  let loaded: PyJson;
  try {
    loaded = pyJsonLoads(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(index)),
    );
  } catch {
    return deferNow("gate index is not readable UTF-8 JSON");
  }
  if (!isDict(loaded)) return deferNow("gate index is not a JSON object");
  for (const [k, v] of Array.from(loaded)) {
    if (!validEntry(k, v)) continue;
    const retry = v.get("retry_after") ?? null;
    if (retry !== null && typeof retry !== "string") deferNow("retry_after needs str()");
    instant(retry);
  }
  return now;
}

export function recordDeferVerdict(
  t: Target,
  now: { stamp: string; micros: number },
  digest: string,
  notes: string[],
  queued: boolean,
): void {
  const ports = deferGatePorts(t.ledger, t.assets, t.env, notes);
  const gate = (name: string): Gate => ({
    gate: name,
    label: t.ref,
    repo: () => t.repo,
    now: () => now,
    inputs: () => null,
    inputDigest: digest,
    retryAfter: null,
    grants: new Map(),
  });
  const pass = gate(queued ? "defer" : "defer-work");
  const hold = gate(queued ? "defer-work" : "defer");
  recordGate(ports, pass, null);
  recordGate(ports, hold, { reason: queued ? "pool-cap" : "usable-selection" });
}

export const isSharedDefer = (e: unknown): string | undefined =>
  deferralReason(e) ??
  (e instanceof Error && e.constructor.name === "Deferral" ? e.message : undefined);
