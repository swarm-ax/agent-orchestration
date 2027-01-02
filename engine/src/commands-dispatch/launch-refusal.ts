// Gate hold and stale payload cleanup for `orch launch` `no-dispatchable-model` / `no-offers`.
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { gatePorts, precheckGate, recordGate } from "../commands-routing/defer-gate-io.ts";
import { gateDigest } from "../commands/ledger/gate-rows.ts";
import { ledgerPath } from "../commands/ledger/store.ts";
import type { YamlMap } from "../core/entry.ts";
import { cleanupLaunchPayload } from "./launch-payload.ts";
import {
  deferStamp,
  gateInputsDigest,
  resolveGateRepo,
  type GateRefusal,
} from "./launch-refusal-digest.ts";
import { action, deferNow, handled, type DispatchEnv, type DispatchResult } from "./result.ts";

type RefusalTarget = { path: string; display: string };
type RefusalOptions = {
  clock?: { stamp: string } | undefined;
  ledger?: string | undefined;
};

export function finishLaunchRefusal(
  r: GateRefusal,
  spec: Parameters<typeof gateInputsDigest>[1],
  specAbs: string,
  target: RefusalTarget,
  repoDir: string,
  assets: YamlMap,
  fields: ReadonlyMap<string, string>,
  env: DispatchEnv,
  options: RefusalOptions,
): DispatchResult {
  const digest = gateInputsDigest(r, spec, assets, fields);
  let assetsText: string;
  try {
    assetsText = readFileSync(resolve(env.cwd, env.assetsPath), "utf8");
  } catch {
    return deferNow("launch refusal assets read needs Python");
  }
  const realLedger = ledgerPath(
    options.ledger === undefined
      ? join(dirname(resolve(env.assetsPath)), "ledger.jsonl")
      : resolve(env.cwd, options.ledger),
    true,
  );
  const routingEnv: Parameters<typeof deferStamp>[1] = {
    cwd: env.cwd,
    assetsPath: env.assetsPath,
    repoRoot: env.repoRoot,
    env: env.env ?? {},
    selectCapture: undefined,
    ledgerPath: options.ledger,
  };
  const stamp = options.clock?.stamp ?? deferStamp(undefined, routingEnv);
  let realSpec: string;
  try {
    realSpec = realpathSync(specAbs);
  } catch {
    return deferNow("launch refusal spec path needs Python");
  }
  const label = `spec-${gateDigest(realSpec).slice(0, 20)}`;
  const repo = resolveGateRepo(repoDir, assets, fields, env);
  const assetView = { map: assets, text: assetsText };
  const now = precheckGate(
    { ledger: realLedger, assets: assetView, env: routingEnv, ref: label, repo },
    stamp,
    false,
  );
  const cleaned = cleanupLaunchPayload(target.path, target.display);
  const gateNotes: string[] = [];
  const ports = gatePorts(realLedger, assetView, env.cwd, env.env ?? {}, gateNotes);
  recordGate(
    ports,
    {
      gate: "launch",
      label,
      repo: () => repo,
      now: () => now,
      inputs: () => null,
      inputDigest: digest,
      retryAfter: null,
      grants: new Map(),
    },
    { reason: r.gateReason ?? r.kind, action: r.action },
  );
  return handled(r.exitCode, [
    ...r.preNotes,
    ...r.notes,
    ...cleaned,
    ...gateNotes,
    action(r.action),
  ]);
}
