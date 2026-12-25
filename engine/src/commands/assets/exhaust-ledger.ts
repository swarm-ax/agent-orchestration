// Pre-opened ledger plan and read helper for K5 `exhaust` (#618).
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

import { ledgerAt, ledgerBeside, sealed } from "../ledger/common.ts";
import { logAssets, namedLedger } from "../ledger/log-assets.ts";
import { repoOf } from "../ledger/log-repo.ts";
import { rowLine } from "../ledger/note.ts";
import { appendLine, hostId } from "../ledger/store.ts";
import { readBounded, textOf } from "../ops/files.ts";
import { deferNow } from "../shared/result.ts";
import { ledgerRefKey } from "./failure-ledger.ts";

export type LedgerPlan = { real: string; rotateAt: number; row: string; durable: boolean };

const SKILL = "skill:agent-orchestration";
export const freshRunId = (): string => randomUUID().replaceAll("-", "");
export const readAssetsPre = (ap: string): string | undefined =>
  existsSync(ap)
    ? (textOf(readBounded(ap, 1024 * 1024), 1024 * 1024) ??
      deferNow("assets unreadable or too large"))
    : undefined;

export function prepareLedger(
  cwd: string,
  ap: string,
  env: Readonly<Record<string, string | undefined>>,
  skillVersion: string,
  durable: boolean,
  a: {
    repo: string;
    ledger: string;
    ts: string;
    sig: string;
    ref: string | undefined;
    runId: string;
  },
): LedgerPlan {
  const [repo, lAssets, named] = [
    repoOf(a.repo, { cwd, env }),
    logAssets(cwd, ap, env, true),
    namedLedger(a.ledger, cwd),
  ];
  const target = named === undefined ? ledgerBeside(lAssets, true) : ledgerAt(lAssets, named);
  hostId(env);
  const seal = sealed({ cwd, assetsPath: ap, env, skillVersion, durable });
  const row = rowLine({
    event: "friction",
    signature: a.sig,
    source: "exhaust",
    ts: a.ts,
    repo: repo || "unknown",
    ref: ledgerRefKey(a.ref) ?? "exhaust",
    category: "unknown",
    severity: "P3",
    component: SKILL,
    note: a.sig,
    run_id: a.runId,
    ...seal,
  });
  return { real: target.real, rotateAt: target.rotateAt, row, durable };
}

export function writeLedgerNote(plan: LedgerPlan, out: string[]): void {
  try {
    appendLine(plan.real, plan.row, plan.durable, undefined, undefined, plan.rotateAt);
  } catch {
    out.push(`note: could not record friction signal; restore write access to '${plan.real}'`);
  }
}
