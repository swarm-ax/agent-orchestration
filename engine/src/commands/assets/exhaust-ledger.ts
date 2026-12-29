// Pre-opened ledger plan and read helper for K5 `exhaust` (#618).
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

import { ledgerAt, ledgerBeside, sealParts, type LedgerMutationEnv } from "../ledger/common.ts";
import { logAssets, namedLedger } from "../ledger/log-assets.ts";
import { repoOf } from "../ledger/log-repo.ts";
import { rowLine } from "../ledger/note.ts";
import { appendLine, appendPreflight, hostLine } from "../ledger/store.ts";
import { readBounded, textOf } from "../ops/files.ts";
import { deferNow } from "../shared/result.ts";
import { ledgerRefKey } from "./failure-ledger.ts";

export { appendLine, appendPreflight, hostLine, rowLine };

export type LedgerEnvIn = LedgerMutationEnv;
export type LP = {
  real: string;
  ledger: string;
  at: number;
  dur: boolean;
  env: Readonly<Record<string, string | undefined>>;
  seal: { key: string; version: string };
  base: Record<string, string>;
};
export const freshRunId = (): string => randomUUID().replaceAll("-", "");
export const readPre = (ap: string): string | undefined =>
  existsSync(ap)
    ? (textOf(readBounded(ap, 1 << 20), 1 << 20) ?? deferNow("unreadable"))
    : undefined;

export function prepareLedger(
  e: LedgerMutationEnv,
  vals: ReadonlyMap<string, string>,
  ts: string,
  runId: string,
): LP {
  const [la, named] = [
    logAssets(e.cwd, e.assetsPath, e.env, true),
    namedLedger(vals.get("--ledger") ?? "", e.cwd),
  ];
  const t = named === undefined ? ledgerBeside(la, true) : ledgerAt(la, named);
  const base: Record<string, string> = {
    event: "friction",
    source: "exhaust",
    ts,
    repo: repoOf(vals.get("--repo") ?? "", { cwd: e.cwd, env: e.env }, la.aliases) ?? "unknown",
    ref: ledgerRefKey(vals.get("--ref")) ?? "exhaust",
    category: "unknown",
    severity: "P3",
    component: "skill:agent-orchestration",
    run_id: runId,
  };
  return {
    real: t.real,
    ledger: t.ledger,
    at: t.rotateAt,
    dur: e.durable !== false,
    env: e.env,
    seal: sealParts(e),
    base,
  };
}

export function writeLedgerNote(p: LP, sig: string, out: string[]): void {
  try {
    const { run_id, ...base } = p.base;
    const line = hostLine(p.env, (host) =>
      rowLine({
        event: "friction",
        signature: sig,
        ...base,
        note: sig,
        run_id,
        host_id: host,
        idempotency_key: p.seal.key,
        skill_version: p.seal.version,
      }),
    );
    appendLine(p.real, line, p.dur, undefined, undefined, p.at);
  } catch {
    out.push(`note: could not record friction signal; restore write access to '${p.real}'`);
  }
}

export function manualResetAction(provider: string, scoped: boolean, fallback?: string): string {
  const clear = scoped ? " and clear the reset group's or model's exhaustion in assets.yaml" : "";
  const next = fallback ?? "run select with the exhausted model removed to find a fallback";
  return `action: ask the user once to apply the manual reset for ${provider}; after confirmation run orch.py status ${provider} ok${clear} and rerun select; if the user declines or does not respond, ${next}`;
}
