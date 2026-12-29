import { join } from "node:path";

import { watchPlansDir } from "../commands-dispatch/host-watch.ts";
import { deferOnUnsafeSidecars } from "../commands/landing/forge/node-locks.ts";
import { reviewsLockPath } from "../commands/landing/forge/state-files.ts";
import { LEDGER_LOCK } from "../commands/ledger/store.ts";
import { textOf } from "../commands/ops/files.ts";
import { createReadJournal, watchPlainGit, type ReadJournal } from "../commands/review/entry-e1.ts";
import { loadPolicy } from "../core/policy.ts";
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

export function checkSelectPolicies(
  journal: ReadJournal,
  roots: readonly string[],
  plainRoot?: string,
): void {
  let board = false;
  try {
    for (const root of new Set(roots)) {
      const read = (file: string) => {
        const path = join(root, file);
        const entry = journal.readFile(path);
        if (entry.kind === "absent") return undefined;
        if (entry.kind !== "file" || (root === plainRoot && entry.symlink))
          return deferNow("invalid policy");
        return entry.bytes;
      };
      for (const file of [".agents/orchestration.md", "AGENTS.md"]) {
        const bytes = read(file);
        if (bytes !== undefined) new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      }
      if (root === plainRoot) {
        const policy = loadPolicy(root, read);
        if (policy.errors.length) deferNow("invalid policy");
        board = policy.fields.has("Board");
      }
    }
  } catch {
    return deferNow("repository policy cannot be read");
  }
  if (board) deferNow("repository policy overrides Board options");
}

export function watchSelectCheckouts(
  journal: ReadJournal,
  roots: readonly string[],
  env: RoutingEnv,
): string | undefined {
  for (const root of new Set(roots)) {
    try {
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

/** Refuse unsafe SQLite sidecars before opening a receipt transaction. */
export function requireSafeReceiptLocks(ledger: string): void {
  deferOnUnsafeSidecars(reviewsLockPath(ledger));
  deferOnUnsafeSidecars(ledger + LEDGER_LOCK);
}
