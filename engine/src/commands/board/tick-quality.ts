// Stalled-claim quality-ledger persistence for `tick`: everything that may defer runs before
// `.conversations.tick.json` is locked or written; once claim state is written, any ledger failure
// (including EFBIG/ENOSPC/partial writes) prints the oracle's warning note and exits 0.
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { checkOverlays, checkStorage, oddStorageText, rotateAt } from "../ledger/log-assets.ts";
import {
  appendBestEffort,
  hasOddArchive,
  LEDGER_LOCK,
  prepareHostId,
  rolledUp,
  type PreparedHostId,
} from "../ledger/store.ts";
import { skillVersion } from "../ops/usage-store.ts";
import { deferNow } from "../selection/types.ts";
import { isAbsent } from "../shared/sandbox.ts";
import type { BoardEnv } from "./sandbox.ts";
import type { TickHost, Time } from "./state.ts";
import { buildQualityRows, formatQualityLines } from "./tick-quality-label.ts";

export { formatQualityLines };

export const QUALITY_CLAIM_WARNING =
  "quality claim telemetry could not be written; restore usage ledger access for future claims";

const RW = constants.R_OK | constants.W_OK;
const RWX = constants.R_OK | constants.W_OK | constants.X_OK;
const UNWRITABLE_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

export type LedgerAppend =
  | { readonly kind: "unwritable" }
  | {
      readonly kind: "ready";
      readonly real: string;
      readonly limit: number;
      readonly version: string;
      readonly hostId: PreparedHostId;
    };
export type QualityPlan = LedgerAppend & { readonly namespace: string };

const errCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;

export function isNonRegularFile(path: string): boolean {
  const found = lstatSync(path, { throwIfNoEntry: false });
  return found !== undefined && !found.isFile();
}

function stateNamespace(statePath: string): string {
  const found = lstatSync(statePath, { throwIfNoEntry: false });
  if (found?.isSymbolicLink() === true) deferNow("conversation state needs Python");
  try {
    return join(realpathSync(dirname(statePath)), basename(statePath));
  } catch {
    return deferNow("conversation state needs Python");
  }
}

function canAccess(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return true;
  } catch (error) {
    const code = errCode(error);
    if (code === "ENOENT") return true;
    if (code !== undefined && UNWRITABLE_CODES.has(code)) return false;
    return deferNow("ledger path is not writable");
  }
}

function checkPlainIfPresent(path: string, label: string): boolean {
  if (isAbsent(path)) return false;
  if (isNonRegularFile(path)) deferNow(`${label} is not a regular file`);
  return true;
}

/** Validate storage, lockability, host ID and skill version before taking the claim lock. */
export function prepareQualityClaims(
  env: BoardEnv,
  host: TickHost,
  statePath: string,
): QualityPlan {
  const namespace = stateNamespace(statePath);
  return { ...prepareLedgerAppend(env, host), namespace };
}

const storageOf = (host: TickHost): NonNullable<TickHost["assets"]>["raw"] =>
  host.assets?.raw ?? new Map();

export function prepareLedgerAppend(env: BoardEnv, host: TickHost): LedgerAppend {
  const raw = storageOf(host);
  try {
    if (oddStorageText(readFileSync(resolve(env.cwd, env.assetsPath), "utf8")))
      deferNow("assets need Python to read");
  } catch (error) {
    if (errCode(error) !== "ENOENT") throw error;
  }
  checkStorage(raw);
  checkOverlays(raw);
  const limit = rotateAt(raw);
  const version = skillVersion();
  const hostId = prepareHostId(env.env ?? process.env);
  const ledger = join(host.dir, "ledger.jsonl");
  const folder = dirname(ledger);
  if (isAbsent(folder)) return { kind: "unwritable" };
  let realDir: string;
  try {
    realDir = realpathSync(folder);
    if (!lstatSync(realDir).isDirectory()) return deferNow("ledger folder is not a directory");
  } catch {
    return deferNow("ledger folder is missing or unreadable");
  }
  const real = join(realDir, basename(ledger));
  if (!isAbsent(real + ".order") || !isAbsent(real + ".usage.jsonl")) {
    deferNow("split or ordered ledger");
  }
  if (rolledUp(real) || hasOddArchive(real)) deferNow("ledger archive needs Python");
  const hasLedger = checkPlainIfPresent(real, "ledger path");
  const hasLock = checkPlainIfPresent(real + LEDGER_LOCK, "ledger lock");
  const writable =
    (!hasLedger || canAccess(real, RW)) &&
    (!hasLock || canAccess(real + LEDGER_LOCK, RW)) &&
    (hasLedger && hasLock ? true : canAccess(realDir, RWX));
  if (!writable) return { kind: "unwritable" };
  return { kind: "ready", real, limit, version, hostId };
}

export function appendWithHost(
  plan: Extract<LedgerAppend, { kind: "ready" }>,
  linesOf: (hostId: string) => string[],
): boolean {
  let hostId: string;
  try {
    hostId = plan.hostId.ensure();
  } catch {
    return false;
  }
  return appendBestEffort(plan.real, () => linesOf(hostId), plan.limit);
}

/** Append deduplicated `stalled-tick` rows; never calls `deferNow` after claim state is written. */
export function appendQualityClaims(
  plan: QualityPlan,
  selected: Parameters<typeof buildQualityRows>[1],
  labels: ReadonlyMap<string, string>,
  when: Time,
): string | undefined {
  const rows = buildQualityRows(plan.namespace, selected, labels, when);
  if (rows.length === 0) return undefined;
  if (plan.kind === "unwritable") return QUALITY_CLAIM_WARNING;
  const ok = appendWithHost(plan, (hostId) => formatQualityLines(rows, hostId, plan.version));
  return ok ? undefined : QUALITY_CLAIM_WARNING;
}
