import { lstatSync } from "node:fs";
import { join } from "node:path";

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
export function selectJournal(): SelectInputs {
  const journal = createReadJournal();
  let failed = false;
  const bytes = (file: string, noFollow = false) => {
    try {
      if (noFollow && lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
        failed = true;
        return undefined;
      }
      const entry = journal.readFile(file);
      if (entry.kind === "absent") return undefined;
      if (
        entry.kind !== "file" ||
        entry.bytes.length > 1024 * 1024 ||
        (noFollow && entry.real !== file)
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
  const check = () => {
    if (failed) deferNow("discovery input needs Python");
  };
  const read = (file: string, max: number) => {
    const entry = journal.readFile(file);
    if (entry.kind === "absent") return undefined;
    if (entry.kind !== "file") return deferNow("dangling input");
    return textOf(entry.bytes, max) ?? deferNow("file needs Python");
  };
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
        if (entry.kind !== "file" || (root === plainRoot && !lstatSync(path).isFile()))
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
): void {
  for (const root of new Set(roots)) {
    if (lstatSync(join(root, ".git"), { throwIfNoEntry: false }) === undefined) {
      journal.addCheck(() => false);
    } else watchPlainGit(journal, root, env.env, { mode: "refs" });
  }
}
