// What a compiled launch checks and prints around its payload file (P-Select-Now+Tel 1b-B, #2966).
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { dirname } from "node:path";

import { shellQuote } from "./pycompat.ts";

/** Format `dispatch-check` preserving an explicit `--ledger`, as Python's `_orch_command` does. */
export function formatDispatchCheckCommand(
  ref: string,
  selectionId: string,
  harness: string,
  explicitLedger?: string,
): string {
  const parts = [
    "orch.py",
    "dispatch-check",
    `--ref=${ref}`,
    `--selection=${selectionId}`,
    ...(explicitLedger === undefined ? [] : ["--ledger", explicitLedger]),
  ];
  return `${parts.map(shellQuote).join(" ")} --harness ${shellQuote(harness)} --observed "$DISPATCH_OBSERVATION"`;
}

/** Refuse a payload destination that cannot be written, before touching the ledger or its lock. */
export function validatePayloadTarget(outPath: string): void {
  const target = lstatSync(outPath, { throwIfNoEntry: false });
  if (target?.isSymbolicLink() === true)
    throw new Error(`refusing to overwrite symlink at ${outPath}`);
  if (target?.isDirectory() === true) throw new Error(`payload path is a directory: ${outPath}`);
  let dir = dirname(outPath);
  while (dir !== dirname(dir) && lstatSync(dir, { throwIfNoEntry: false }) === undefined)
    dir = dirname(dir);
  if (!statSync(dir).isDirectory()) throw new Error(`parent path is not a directory: ${dir}`);
  accessSync(dir, constants.W_OK | constants.X_OK);
}
