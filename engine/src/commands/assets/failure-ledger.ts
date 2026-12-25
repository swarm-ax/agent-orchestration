import { dirname, join, resolve } from "node:path";

import type { YamlMap } from "../../core/entry.ts";
import { entriesOf } from "../../host/ledger.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { sealed, type LedgerMutationEnv } from "../ledger/common.ts";
import { namedLedger, rotateAt } from "../ledger/log-assets.ts";
import { rowLine } from "../ledger/note.ts";
import { appendLine, hostId, ledgerPath } from "../ledger/store.ts";
import { decodedRun, runKey } from "../shared/run-id.ts";

const ROLES = new Set(["implementer", "reviewer", "orchestrator"]);
class DuplicateRow extends Error {}

const entryRole = (row: Record<string, unknown>): string =>
  typeof row.role === "string" && (ROLES.has(row.role) || row.role === "unknown")
    ? row.role
    : "implementer";
export const ledgerRefKey = (ref: unknown): string | undefined =>
  typeof ref === "string" && ref.trim() !== "" ? (cleanRef(ref) ?? undefined) : undefined;
const sameRun = (a: unknown, b: unknown): boolean => {
  const ka = typeof a === "string" ? runKey(a) : undefined;
  const kb = typeof b === "string" ? runKey(b) : undefined;
  return ka !== undefined && kb !== undefined && decodedRun(ka) === decodedRun(kb);
};
const rowProvider = (row: Record<string, unknown>): string | undefined => {
  if (typeof row.provider !== "string" || row.provider === "") return undefined;
  return row.provider_given === true ||
    (row.provider_given === undefined && row.provider !== "unknown")
    ? row.provider
    : undefined;
};

export function refusalRecorded(
  real: string,
  repo: string,
  ref: string,
  role: string,
  run: string | undefined,
): boolean {
  if (run === undefined || run === "" || repo === "") return false;
  try {
    for (const [, row] of entriesOf(dirname(real), undefined, false)) {
      if (
        row.event === "friction" &&
        row.category === "refusal" &&
        row.repo === repo &&
        ledgerRefKey(row.ref) === ref &&
        entryRole(row) === role &&
        sameRun(row.run_id, run)
      )
        return true;
    }
  } catch {
    return false;
  }
  return false;
}

export type RefusalScan = {
  attemptsBy: Map<string | undefined, number>;
  refused: Set<string>;
  families: Set<string>;
  unattributed: number;
  replay:
    | {
        recorded: string | undefined;
        attempts: number;
        refused: Set<string>;
        families: Set<string>;
        unattributed: number;
      }
    | undefined;
};

export function scanRefusals(
  real: string,
  repo: string,
  ref: string,
  role: string,
  run: string | undefined,
): RefusalScan {
  const attemptsBy = new Map<string | undefined, number>();
  let [refused, families, unattributed] = [new Set<string>(), new Set<string>(), 0];
  let replay: RefusalScan["replay"];
  for (const [, row] of entriesOf(dirname(real), undefined, true)) {
    if (row.repo !== repo || ledgerRefKey(row.ref) !== ref || entryRole(row) !== role) continue;
    if (row.event === "friction" && row.category === "refusal") {
      const other = rowProvider(row);
      const prior = attemptsBy.get(other) ?? 0;
      attemptsBy.set(other, prior + 1);
      if (other !== undefined) refused.add(other);
      if (
        !(other === undefined && !("provider_given" in row)) &&
        typeof row.family === "string" &&
        row.family !== ""
      )
        families.add(row.family);
      else unattributed += 1;
      if (run !== undefined && run !== "" && replay === undefined && sameRun(run, row.run_id))
        replay = {
          recorded: other,
          attempts: prior,
          refused: new Set(refused),
          families: new Set(families),
          unattributed,
        };
    } else if (row.event === "complete" && row.outcome === "ok") {
      attemptsBy.clear();
      [refused, families, unattributed] = [new Set<string>(), new Set<string>(), 0];
    }
  }
  return { attemptsBy, refused, families, unattributed, replay };
}

export function priorFailures(
  real: string,
  ref: string,
  repo: string,
  role: string,
  capped: boolean,
): string[] {
  const seen: string[] = [];
  for (const [, row] of entriesOf(dirname(real), undefined, false)) {
    if (ledgerRefKey(row.ref) !== ref || row.event === "friction") continue;
    if (capped && (row.repo !== repo || entryRole(row) !== role)) continue;
    if (
      row.failure_class === "context-cap" ||
      row.failure_class === "tool" ||
      row.failure_class === "unknown"
    )
      seen.push(row.failure_class);
    else if (
      row.outcome === "ok" &&
      (row.failure_class === undefined || row.failure_class === null || row.failure_class === "")
    )
      seen.length = 0;
  }
  return seen;
}

export function priorRateLimits(real: string, repo: string, ref: string, role: string): number {
  let n = 0;
  for (const [, row] of entriesOf(dirname(real), undefined, false)) {
    if (
      row.event !== "complete" ||
      row.repo !== repo ||
      ledgerRefKey(row.ref) !== ref ||
      entryRole(row) !== role
    )
      continue;
    if (row.outcome === "ok") n = 0;
    else if (row.failure_class === "rate-limit") n += 1;
  }
  return n;
}

const hasDup = (real: string, repo: string, ref: string, hash: string): boolean => {
  for (const [, row] of entriesOf(dirname(real), undefined, false))
    if (row.event === "friction" && row.repo === repo && row.ref === ref && row.error_hash === hash)
      return true;
  return false;
};

export function openTarget(
  cwd: string,
  ledger: string | undefined,
  assetsPath: string,
  assets: YamlMap,
  env: Readonly<Record<string, string | undefined>>,
  writeFriction: boolean,
): { real: string; limit: number } {
  const real = ledgerPath(
    namedLedger(ledger ?? "", cwd) ?? join(dirname(resolve(cwd, assetsPath)), "ledger.jsonl"),
    true,
  );
  if (writeFriction) hostId(env);
  return { real, limit: rotateAt(assets) };
}

export function appendRow(
  real: string,
  row: Record<string, unknown>,
  env: LedgerMutationEnv,
  limit: number,
  dedup: boolean,
): void {
  const line = rowLine({ ...row, ...sealed(env) });
  if (!dedup) {
    appendLine(real, line, env.durable !== false, undefined, undefined, limit);
    return;
  }
  const [repo, ref, hash] = [String(row.repo), String(row.ref), String(row.error_hash)];
  if (hasDup(real, repo, ref, hash)) return;
  try {
    appendLine(
      real,
      line,
      env.durable !== false,
      () => {
        if (hasDup(real, repo, ref, hash)) throw new DuplicateRow();
      },
      undefined,
      limit,
    );
  } catch (err) {
    if (!(err instanceof DuplicateRow)) throw err;
  }
}
