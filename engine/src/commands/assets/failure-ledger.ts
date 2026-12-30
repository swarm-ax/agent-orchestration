import { cleanRef } from "../../projection/clean-ref.ts";
import { ledgerAt, ledgerBeside, sealParts, type LedgerMutationEnv } from "../ledger/common.ts";
import { logAssets, namedLedger } from "../ledger/log-assets.ts";
import { rowLine } from "../ledger/note.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { appendLine, appendPreflight, hostLine, prepareHostId } from "../ledger/store.ts";
import { parseJson } from "../selection/io.ts";
import { finish, handled } from "../shared/result.ts";
import { runKey } from "../shared/run-id.ts";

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
  return ka !== undefined && ka === (typeof b === "string" ? runKey(b) : undefined);
};
const rowProvider = (row: Record<string, unknown>): string | undefined => {
  if (typeof row.provider !== "string" || row.provider === "") return undefined;
  return row.provider_given === true ||
    ((row.provider_given === undefined || row.provider_given === null) &&
      row.provider !== "unknown")
    ? row.provider
    : undefined;
};

function* rowsOfFile(real: string, strict: boolean): Generator<Record<string, unknown>> {
  for (const { text } of ledgerLines(real)) {
    if (text.trim() === "") continue;
    const value = parseJson(text);
    if (value !== null && typeof value === "object" && !Array.isArray(value))
      yield value as Record<string, unknown>;
    else if (strict)
      finish(
        handled(1, [
          "error: ledger contains an invalid or non-object row",
          "action: repair the ledger and rerun failure",
        ]),
      );
  }
}

export function refusalRecorded(
  real: string,
  repo: string,
  ref: string,
  role: string,
  run: string | undefined,
): boolean {
  if (run === undefined || run === "" || repo === "") return false;
  for (const row of rowsOfFile(real, false)) {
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
  for (const row of rowsOfFile(real, true)) {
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
  repoKey: (name: string) => string = (name) => name,
): string[] {
  const seen: string[] = [];
  for (const row of rowsOfFile(real, false)) {
    if (ledgerRefKey(row.ref) !== ref || row.event === "friction") continue;
    if (
      capped &&
      (typeof row.repo !== "string" || repoKey(row.repo) !== repo || entryRole(row) !== role)
    )
      continue;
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

export function priorRateLimits(
  real: string,
  repo: string,
  ref: string,
  role: string,
  repoKey: (name: string) => string = (name) => name,
): number {
  let n = 0;
  for (const row of rowsOfFile(real, false)) {
    if (
      row.event !== "complete" ||
      typeof row.repo !== "string" ||
      repoKey(row.repo) !== repo ||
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
  for (const row of rowsOfFile(real, false))
    if (row.event === "friction" && row.repo === repo && row.ref === ref && row.error_hash === hash)
      return true;
  return false;
};

export function openTarget(
  cwd: string,
  ledger: string | undefined,
  assetsPath: string,
  env: Readonly<Record<string, string | undefined>>,
  writeFriction: boolean,
): { real: string; limit: number } {
  const assets = logAssets(cwd, assetsPath, env, false);
  const named = namedLedger(ledger ?? "", cwd);
  const target = named === undefined ? ledgerBeside(assets, true) : ledgerAt(assets, named);
  if (writeFriction) prepareHostId(env);
  return { real: target.real, limit: target.rotateAt };
}

export function preflightAppend(real: string, env: LedgerMutationEnv): void {
  sealParts(env);
  appendPreflight(real);
}

export function appendRow(
  real: string,
  row: Record<string, unknown>,
  env: LedgerMutationEnv,
  limit: number,
  dedup: boolean,
  locked?: () => void,
): void {
  const seal = sealParts(env);
  const line = hostLine(env.env, (host) =>
    rowLine({ ...row, host_id: host, idempotency_key: seal.key, skill_version: seal.version }),
  );
  if (!dedup) {
    appendLine(real, line, env.durable !== false, undefined, undefined, limit);
    return;
  }
  const [repo, ref, hash] = [String(row.repo), String(row.ref), String(row.error_hash)];
  if (hasDup(real, repo, ref, hash)) {
    prepareHostId(env.env).ensure();
    return;
  }
  try {
    appendLine(
      real,
      line,
      env.durable !== false,
      () => {
        locked?.();
        if (hasDup(real, repo, ref, hash)) throw new DuplicateRow();
      },
      undefined,
      limit,
    );
  } catch (err) {
    if (!(err instanceof DuplicateRow)) throw err;
    prepareHostId(env.env).ensure();
  }
}
