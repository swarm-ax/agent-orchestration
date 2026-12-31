import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { watchPlansDir } from "../commands-dispatch/host-watch.ts";
import { reviewsLockPath } from "../commands/landing/forge/state-files.ts";
import { LEDGER_LOCK } from "../commands/ledger/store.ts";
import { textOf } from "../commands/ops/files.ts";
import { createReadJournal, watchPlainGit, type ReadJournal } from "../commands/review/entry-e1.ts";
import { deferOnUnsafeLock } from "../commands/shared/lock-db.ts";
import { hasDroppedGitStateEnv, loadPolicy } from "../core/entry.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export type SelectInputs = {
  journal: ReadJournal;
  read: (file: string, max: number) => string | undefined;
  bytes: (file: string, noFollow?: boolean) => Buffer | undefined;
  check: () => void;
};

export function selectJournal(pathsRoot?: string): SelectInputs {
  const journal = createReadJournal();
  let failed = false;
  const bytes = (file: string, noFollow = false): Buffer | undefined => {
    try {
      const entry = journal.readFile(file);
      if (entry.kind === "absent") return undefined;
      if (
        entry.kind !== "file" ||
        entry.bytes.length > 1024 * 1024 ||
        (noFollow && entry.symlink)
      ) {
        failed = true;
        return undefined;
      }
      return entry.bytes;
    } catch {
      failed = true;
      return undefined;
    }
  };
  const check = (): void => {
    if (failed) deferNow("discovery input needs Python");
  };
  const read = (file: string, max: number): string | undefined => {
    const entry = journal.readFile(file);
    if (entry.kind === "absent") return undefined;
    if (entry.kind !== "file") return deferNow("dangling input");
    return textOf(entry.bytes, max) ?? deferNow("file needs Python");
  };
  if (pathsRoot !== undefined) {
    const policy = loadPolicy(pathsRoot, (file) => bytes(join(pathsRoot, file), true));
    check();
    if (policy.fields.has("Review-skip")) deferNow("override target needs Python");
  }
  return { journal, read, bytes, check };
}

export { checkSelectPolicies } from "./select-policy.ts";

// A missing .git at cwd alone could be a subdirectory or a bare repository.
function outsideCheckout(root: string, env: RoutingEnv): boolean {
  if (root !== env.cwd || hasDroppedGitStateEnv(env.env, [])) return false;
  if (realpathSync.native(root) !== root) return false;
  for (let dir = root; ; dir = dirname(dir)) {
    for (const name of [".git", "HEAD"])
      if (lstatSync(join(dir, name), { throwIfNoEntry: false })) return false;
    if (dir === dirname(dir)) return true;
  }
}

export function watchSelectCheckouts(
  journal: ReadJournal,
  roots: readonly string[],
  env: RoutingEnv,
  outside?: () => void,
): string | undefined {
  for (const root of new Set(roots)) {
    try {
      if (outside !== undefined && outsideCheckout(root, env)) {
        outside();
        journal.addCheck(() => outsideCheckout(root, env));
        continue;
      }
      watchPlainGit(journal, root, env.env, { mode: "refs", scoped: true });
    } catch (error) {
      journal.deferWrites();
      return error instanceof Error ? error.message : "unsupported or changed Git checkout";
    }
  }
  return undefined;
}

export function watchSelectPlans(journal: ReadJournal, plansDir: string): string | undefined {
  try {
    watchPlansDir(journal, plansDir);
    return undefined;
  } catch (error) {
    journal.deferWrites();
    return error instanceof Error ? error.message : "plans folder needs Python";
  }
}

/** Refuse unsafe lock files before opening a receipt transaction. */
export function requireSafeReceiptLocks(ledger: string): void {
  deferOnUnsafeLock(reviewsLockPath(ledger));
  deferOnUnsafeLock(ledger + LEDGER_LOCK);
}

export function requireQueryOnly(journal: ReadJournal, file: string, env: RoutingEnv): void {
  if (env.env.AO_LEDGER_CACHE !== "0" && lstatSync(file, { throwIfNoEntry: false }) !== undefined)
    deferNow("selection cache update");
  if (journal.readFile(file + ".gates.json").kind !== "absent")
    deferNow("query requires a gate update");
}
