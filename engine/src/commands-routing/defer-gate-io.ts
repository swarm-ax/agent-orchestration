// Pre-write checks, repo resolution, and gate recording for plain `orch.py defer`.
import { nodeStateFiles } from "../commands/landing/forge/state-files.ts";
import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import { gateLabel, gateRepoLabel } from "../commands/ledger/gate-rows.ts";
import { checkGateIndex } from "../commands/ledger/gate-state.ts";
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

export function precheckGate(
  t: Target,
  stamp: string,
  strictIndex = false,
): { stamp: string; micros: number } {
  const now = parseGateStamp(stamp);
  checkDeferWriter(t.ledger, t.assets, t.env);
  gateLabel(t.ref);
  gateRepoLabel(t.repo);
  const index = `${nodeStateFiles(t.env.cwd).realpath(t.ledger)}.gates.json`;
  checkGateIndex(index, strictIndex);
  return now;
}

export function recordDeferRefusal(
  t: Target,
  now: { stamp: string; micros: number },
  digest: string,
  notes: string[],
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
  recordGate(ports, gate("defer-work"), null);
  recordGate(ports, gate("defer"), { reason: "usable-selection" });
}

export const isSharedDefer = (e: unknown): string | undefined =>
  deferralReason(e) ??
  (e instanceof Error && e.constructor.name === "Deferral" ? e.message : undefined);
