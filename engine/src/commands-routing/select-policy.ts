import { lstatSync, statSync } from "node:fs";
import { join } from "node:path";

import { shellQuote } from "../commands-dispatch/pycompat.ts";
import type { ReadJournal } from "../commands/review/entry-e1.ts";
import { loadPolicy } from "../core/policy.ts";
import { openPolicy } from "../host/policy.ts";
import { readRegularFile } from "../regular-file.ts";
import { action, deferNow, finish, handled, isFinished } from "./types.ts";

export function checkSelectPolicies(
  journal: ReadJournal,
  roots: readonly string[],
  plainRoot: string | undefined,
  mode: "rank" | "item" | "strict",
  validateHold: () => void,
): boolean {
  let relaxed = false;
  let board = false;
  try {
    for (const root of new Set(roots)) {
      let primary = false;
      const read = (file: string) => {
        const path = join(root, file);
        const entry = journal.readFile(path);
        if (entry.kind === "absent") return undefined;
        if (entry.kind === "dangling" && mode === "rank" && !primary) {
          validateHold();
          finish(
            handled(1, [
              action(
                `hold; run orch.py policy --check --repo-dir ${shellQuote(root)} and repair the policy`,
              ),
            ]),
          );
        }
        if (entry.kind !== "file" || (mode === "strict" && root === plainRoot && entry.symlink))
          return deferNow("invalid policy");
        if (mode === "item" && entry.symlink) relaxed = true;
        return entry.bytes;
      };
      for (const file of [".agents/orchestration.md", "AGENTS.md"]) {
        const bytes = read(file);
        if (bytes !== undefined) {
          try {
            new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          } catch {
            if (mode === "strict") deferNow("invalid policy");
            relaxed = true;
          }
        }
        if (file === ".agents/orchestration.md") primary = bytes !== undefined;
      }
      if (root === plainRoot) {
        const policy = loadPolicy(root, read);
        if (policy.errors.length) deferNow("invalid policy");
        board = policy.fields.has("Board");
      }
    }
  } catch (error) {
    if (isFinished(error)) throw error;
    return deferNow("repository policy cannot be read");
  }
  if (board) deferNow("repository policy overrides Board options");
  return relaxed;
}

export class UnreadableRepositoryPolicy extends Error {
  constructor() {
    super("repository policy cannot be read");
  }
}

function policyFile(path: string): "dangling" | "absent" | "readable" | "unreadable" {
  let bytes: Buffer;
  try {
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return "absent";
    const info = statSync(path, { throwIfNoEntry: false });
    if (info === undefined) return "dangling";
    if (!info.isFile() || (info.mode & 0o444) === 0) return "unreadable";
    bytes = readRegularFile(path);
  } catch {
    return "unreadable";
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Python parses repository policy with replacement characters.
    deferNow("repository policy cannot be read");
  }
  return "readable";
}

export function requireReadablePolicy(root: string): void {
  const primary = policyFile(join(root, ".agents/orchestration.md"));
  if (primary === "dangling") deferNow("repository policy cannot be read");
  if (primary === "unreadable") throw new UnreadableRepositoryPolicy();
  const fallback = policyFile(join(root, "AGENTS.md"));
  if (fallback === "dangling") deferNow("repository policy cannot be read");
  if (fallback !== "unreadable") return;
  // With a primary policy, Python only consults AGENTS.md for a duplicate-policy warning.
  if (primary === "readable") deferNow("repository policy cannot be read");
  throw new UnreadableRepositoryPolicy();
}

/** @public Python reads the policy of the working directory's checkout even under `--repo-dir`: one it
 * cannot read stops it, and a `Board` block changes what the plans say. */
export function requirePlainPolicy(root: string): void {
  requireReadablePolicy(root);
  let board: boolean;
  try {
    board = openPolicy(root).fields.has("Board");
  } catch {
    return deferNow("repository policy cannot be read");
  }
  if (board) deferNow("repository policy overrides Board options");
}
