// Pre-opened ledger plan and read helper for K5 `exhaust` (#618).
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

import { ledgerAt, ledgerBeside, sealed, type LedgerMutationEnv } from "../ledger/common.ts";
import { logAssets, namedLedger } from "../ledger/log-assets.ts";
import { repoOf } from "../ledger/log-repo.ts";
import { rowLine } from "../ledger/note.ts";
import { appendLine, hostId } from "../ledger/store.ts";
import { readBounded, textOf } from "../ops/files.ts";
import { deferNow } from "../shared/result.ts";
import { ledgerRefKey } from "./failure-ledger.ts";

export type LP = { real: string; at: number; dur: boolean; base: Record<string, string> };
export const freshRunId = (): string => randomUUID().replaceAll("-", "");
export const readPre = (ap: string): string | undefined =>
  existsSync(ap)
    ? (textOf(readBounded(ap, 1 << 20), 1 << 20) ?? deferNow("unreadable"))
    : undefined;

export function prepareLedger(
  e: LedgerMutationEnv,
  ap: string,
  vals: ReadonlyMap<string, string>,
  ts: string,
  runId: string,
): LP {
  const [la, named] = [
    logAssets(e.cwd, ap, e.env, true),
    namedLedger(vals.get("--ledger") ?? "", e.cwd),
  ];
  const t = named === undefined ? ledgerBeside(la, true) : ledgerAt(la, named);
  hostId(e.env);
  const seal = sealed(e);
  const [repo, ref] = [
    repoOf(vals.get("--repo") ?? "", { cwd: e.cwd, env: e.env }) || "unknown",
    ledgerRefKey(vals.get("--ref")) ?? "exhaust",
  ];
  const base: Record<string, string> = {
    event: "friction",
    source: "exhaust",
    ts,
    repo,
    ref,
    category: "unknown",
    severity: "P3",
    component: "skill:agent-orchestration",
    run_id: runId,
    ...seal,
  };
  return { real: t.real, at: t.rotateAt, dur: e.durable !== false, base };
}

export function writeLedgerNote(p: LP, sig: string, out: string[]): void {
  try {
    appendLine(
      p.real,
      rowLine({ ...p.base, signature: sig, note: sig }),
      p.dur,
      undefined,
      undefined,
      p.at,
    );
  } catch {
    out.push(`note: could not record friction signal; restore write access to '${p.real}'`);
  }
}
