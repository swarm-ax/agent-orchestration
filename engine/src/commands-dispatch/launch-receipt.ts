import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";

import { refIdentity, safeRef } from "../commands/ledger/attempt.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import { AppendFailed, appendLine, hostLine, ledgerPath } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import {
  buildSelectReceiptRow,
  cleanupStaleLaunchPayloads,
  formatCompiledLaunchOutput,
  formatDispatchCheckCommand,
  renderSelectLedgerLine,
  safeRealPath,
  validatePayloadTarget,
} from "./launch-payload.ts";
import { reviewerDegradation, type ResolvedOffer } from "./launch-roles.ts";
import type { ParsedLaunchSpec } from "./launch-spec.ts";
import {
  action,
  deferNow,
  handled,
  isDeferral,
  type DispatchEnv,
  type DispatchResult,
} from "./result.ts";
export type { ParsedLaunchSpec };
export type Offer = ResolvedOffer;
export type Compiled = {
  message: string;
  record: (outPath: string, writePayload?: () => void) => DispatchResult;
};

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
  explicitLedger?: string,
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
  return (outPath, writePayload) => {
    if (safeRealPath(file) === safeRealPath(outPath)) {
      return deferNow("ledger path matches payload path");
    }
    const writeFail = (err: string): DispatchResult =>
      handled(1, [
        `error: cannot write payload to ${outPath}: ${err}`,
        "error: 1 problem(s); action: pass a writable file path to --out and rerun launch",
      ]);
    try {
      validatePayloadTarget(outPath);
    } catch (error) {
      return writeFail(error instanceof Error ? error.message : String(error));
    }
    const state: { writeError: string | undefined; wrote: boolean } = {
      writeError: undefined,
      wrote: false,
    };
    const ready =
      writePayload === undefined
        ? undefined
        : (): void => {
            try {
              writePayload();
              state.wrote = true;
            } catch (error) {
              state.writeError = error instanceof Error ? error.message : String(error);
              throw error;
            }
          };
    try {
      appendLine(file, line, true, undefined, ready);
    } catch (error) {
      if (state.writeError !== undefined) return writeFail(state.writeError);
      if (isDeferral(error) || error instanceof AppendFailed) throw error;
      if (!state.wrote) {
        return handled(1, [action("restore selection ledger access and rerun launch")]);
      }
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
      verifyCommand: formatDispatchCheckCommand(ref, runId, r.harness, explicitLedger),
    });
    return handled(0, report.stdout, report.stderr);
  };
}
