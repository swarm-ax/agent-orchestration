import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";

import { refIdentity, safeRef } from "../commands/ledger/attempt.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import { appendLine, hostLine, ledgerPath } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import {
  buildSelectReceiptRow,
  cleanupStaleLaunchPayloads,
  formatCompiledLaunchOutput,
  renderSelectLedgerLine,
} from "./launch-payload.ts";
import { reviewerDegradation, type ResolvedOffer } from "./launch-roles.ts";
import type { ParsedLaunchSpec } from "./launch-spec.ts";
import { action, deferNow, handled, type DispatchEnv, type DispatchResult } from "./result.ts";
export type { ParsedLaunchSpec };
export type Offer = ResolvedOffer;
export type Compiled = { message: string; record: (outPath: string) => DispatchResult };

export function selectionLedger(env: DispatchEnv, ref: string, explicitLedger?: string): string {
  if (!safeRef(ref)) deferNow("compiled launch needs Python ref identity");
  const target =
    explicitLedger !== undefined
      ? resolve(env.cwd, explicitLedger)
      : join(dirname(resolve(env.cwd, env.assetsPath)), "ledger.jsonl");
  return ledgerPath(target);
}
export function failedLaunch(specAbs: string, harness: string, message: string): DispatchResult {
  return handled(1, [...cleanupStaleLaunchPayloads(specAbs, harness), action(message)]);
}
export function receipt(
  r: Offer,
  spec: ParsedLaunchSpec,
  repo: string,
  ref: string,
  paths: string[],
  briefSha: string,
  now: Date,
  env: DispatchEnv,
  file: string,
  specAbs: string,
  ts: string = localStamp(now),
): Compiled["record"] {
  const runId = randomUUID().replaceAll("-", "");
  const row = buildSelectReceiptRow({
    ts,
    repo,
    ref,
    runId,
    role: spec.role,
    complexity: r.complexity,
    risk: r.risk,
    rubric: spec.rubric,
    rung: r.ref,
    serviceTier: r.serviceTier,
    candidates: [r.ref],
    providerInstance: r.poolId,
    scoreBreakdown: { [r.ref]: { capability: r.capability, measured_cost: r.measuredCost } },
    provisional: false,
    briefSha,
    paths,
    taskShape: { touches_high_risk: r.risk === "high" },
  });
  const line = hostLine(env.env ?? process.env, (host) =>
    renderSelectLedgerLine({
      ...row,
      ref_identity: refIdentity(repo, ref),
      host_id: host,
      idempotency_key: randomUUID().replaceAll("-", ""),
      skill_version: skillVersion(),
    }),
  );
  return (outPath) => {
    try {
      appendLine(file, line, true);
    } catch {
      return failedLaunch(specAbs, r.harness, "restore selection ledger access and rerun launch");
    }
    const degraded = reviewerDegradation(r);
    const report = formatCompiledLaunchOutput({
      roleHeading: r.roleHeading,
      reviewerLines: degraded.lines,
      reviewerActionSuffix: degraded.actionSuffix,
      requested: `${r.ref} (service_tier=${r.serviceTier})`,
      outPath,
      preNotes: r.preNotes,
      notes: r.notes,
      isCodex: r.isCodex,
      plain: false,
      selectionId: runId,
      verifyCommand: `orch.py dispatch-check --ref=${ref} --selection=${runId} --harness ${r.harness} --observed "$DISPATCH_OBSERVATION"`,
    });
    return handled(0, report.stdout, report.stderr);
  };
}
