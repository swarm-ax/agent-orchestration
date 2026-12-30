// What a compiled launch checks and prints around its payload file (P-Select-Now+Tel 1b-B, #2966).
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { dirname } from "node:path";

import { admitRound } from "../commands/review/round-admission.ts";
import { shellQuote } from "./pycompat.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

/**
 * A numbered ref (`916`, `#916`, `pr-916`) can name an item the ledger already spells another way.
 * Python holds those for every role, so they stay there.
 */
export function admitNumberedRef(
  env: DispatchEnv,
  item: { ref: string; repo: string; repoDir: string },
  file: string,
): void {
  const admission = admitRound(
    { ref: item.ref, repo_dir: item.repoDir, assets: env.assetsPath, ledger: file, brief: true },
    env.cwd,
    env.env ?? {},
  );
  if (admission.admissionHold(item.repo) !== undefined) deferNow("review admission needs Python");
  admission.verify();
}

/** Format `dispatch-check` preserving explicit `--assets` and `--ledger`, as `_orch_command` does. */
export function formatDispatchCheckCommand(
  ref: string,
  selectionId: string,
  harness: string,
  explicitLedger?: string,
  explicitAssets?: string,
): string {
  const parts = [
    "orch.py",
    "dispatch-check",
    `--ref=${ref}`,
    `--selection=${selectionId}`,
    ...(explicitAssets === undefined ? [] : ["--assets", explicitAssets]),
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
