// The `--catalog` of a call that records: Python opens it once it holds the reviews lock.
import { accessSync, constants, existsSync, statSync } from "node:fs";

import * as models from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import type { SelectInputs } from "./select-journal.ts";
import { finishLedgerFailure } from "./select-lock-preflight.ts";
import { localCatalog, readCatalog, requirePlainLocal } from "./select-query-files.ts";
import type { RoutingEnv } from "./types.ts";

/** Whether Python's `open` of a ranking input fails; an optional one it cannot stat is absent. */
function unreadable(path: string, optional: boolean): boolean {
  if (!existsSync(path)) return !optional;
  try {
    accessSync(path, constants.R_OK);
    return statSync(path).isDirectory();
  } catch {
    return true;
  }
}

export const shippedCatalog = (
  assets: string,
  read: (file: string) => string | undefined,
): models.Catalog => models.loadCatalog(skillFile("catalog.yaml"), assets, read);

/** Whether the call reads other inputs and records nothing. */
export const queriesAlone = ({ queryFiles: files }: RoutingEnv): boolean =>
  files !== undefined && files.recorded === undefined;

/** Under the lock Python reports a catalog it cannot open as lost ledger access. */
export function requireLocalCatalog(env: RoutingEnv, assets: string): void {
  if (env.queryFiles?.locked?.held === true && unreadable(localCatalog(assets), true))
    finishLedgerFailure();
}

/** The `--catalog` of a call that records; `lost` under the lock when Python cannot open it. */
export function recordedCatalog(
  env: RoutingEnv,
  assets: string,
  inputs: SelectInputs,
): { catalog?: models.Catalog; lost: boolean } {
  const path = env.queryFiles?.recorded;
  if (path === undefined) return { lost: false };
  if (env.queryFiles?.locked?.held === true && unreadable(path, false)) return { lost: true };
  requirePlainLocal(assets, inputs);
  return { catalog: readCatalog(path, assets, inputs), lost: false };
}
