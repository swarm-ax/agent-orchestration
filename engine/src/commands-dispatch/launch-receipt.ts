import { dirname, join, resolve } from "node:path";

import { portedRef, refIdentity, safeRef } from "../commands/ledger/attempt.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import {
  AppendFailed,
  appendLine,
  appendPreflight,
  hostLine,
  LEDGER_LOCK,
  ledgerPath,
} from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { readableLaunchLock } from "./launch-lock-state.ts";
import {
  admitNumberedRef,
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
  record?: (outPath: string, writePayload: () => void, finishProbe: () => void) => DispatchResult;
};

export function selectionLedger(
  env: DispatchEnv,
  item: { ref: string; repo: string; repoDir: string },
  explicitLedger?: string,
): string {
  const { ref } = item;
  if (!portedRef(ref)) deferNow("compiled launch needs Python ref identity");
  const file = ledgerPath(
    explicitLedger === undefined
      ? join(dirname(resolve(env.cwd, env.assetsPath)), "ledger.jsonl")
      : resolve(env.cwd, explicitLedger),
    true,
  );
  if (!safeRef(ref)) admitNumberedRef(env, item, file);
  return file;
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
  rotateAt: number,
  ts: string = localStamp(now),
  explicitLedger?: string,
): NonNullable<Compiled["record"]> {
  const runId = crypto.randomUUID().replaceAll("-", "");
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
      idempotency_key: crypto.randomUUID().replaceAll("-", ""),
      skill_version: skillVersion(),
    }),
  );
  return (outPath, writePayload, finishProbe) => {
    if (safeRealPath(file) === safeRealPath(outPath))
      return deferNow("ledger path matches payload path");
    const writeFail = (error: unknown): DispatchResult =>
      handled(1, [
        `error: cannot write payload to ${outPath}: ${error instanceof Error ? error.message : String(error)}`,
        "error: 1 problem(s); action: pass a writable file path to --out and rerun launch",
      ]);
    try {
      validatePayloadTarget(outPath);
    } catch (error) {
      return writeFail(error);
    }
    appendPreflight(file, rotateAt);
    try {
      if (!readableLaunchLock(file + LEDGER_LOCK)) deferNow("ledger lock is unusable or busy");
    } catch {
      deferNow("ledger lock is unusable or busy");
    }
    finishProbe();
    const state: { writeError: unknown; wrote: boolean } = { writeError: undefined, wrote: false };
    // The payload is written once the ledger is open and checked, right before the receipt row.
    const ready = (): void => {
      try {
        writePayload();
        state.wrote = true;
      } catch (error) {
        state.writeError = error;
        throw error;
      }
    };
    try {
      appendLine(file, line, true, undefined, ready, rotateAt);
    } catch (error) {
      if (state.writeError !== undefined) return writeFail(state.writeError);
      if (isDeferral(error) || error instanceof AppendFailed) throw error;
      const message = "restore selection ledger access and rerun launch";
      // Nothing was written yet, so a payload from an earlier run stays.
      if (!state.wrote) return handled(1, [action(message)]);
      return failedLaunch(specAbs, r.harness, message);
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
      plain: r.harness !== "t3" && r.harness !== "codex",
      selectionId: runId,
      verifyCommand: formatDispatchCheckCommand(
        ref,
        runId,
        r.harness,
        explicitLedger,
        env.assetsFlag,
      ),
    });
    return handled(0, report.stdout, report.stderr);
  };
}
