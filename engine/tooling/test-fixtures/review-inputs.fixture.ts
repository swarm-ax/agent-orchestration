// #617 P4a: helpers the round-input differentials share: the TypeScript answer in the shape the
// Python harness gives, a Git command for fixture checkouts, and a scratch folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PyValueError } from "../../src/commands/landing/forge/errors.ts";
import { Defer } from "../../src/commands/review/report-text.ts";

/** `["ok", run()]` as the harness gives Python's answer, or `deferred`. */
export function answer(run: () => unknown): unknown {
  try {
    return ["ok", run()];
  } catch (error) {
    if (error instanceof Defer) return "deferred";
    throw error;
  }
}

/** `run()` in a body that catches `ValueError`: `["ok", value]` or `["ValueError", message]`. */
export function valueError(run: () => unknown): unknown {
  try {
    return ["ok", run()];
  } catch (error) {
    if (error instanceof PyValueError) return ["ValueError", error.message];
    throw error;
  }
}

/** `git <args>` in `cwd` for a fixture checkout; it must succeed. */
export const git = (cwd: string, ...args: string[]): void =>
  assert.equal(
    spawnSync("git", args, { cwd, env: { PATH: process.env.PATH } }).status,
    0,
    args.join(" "),
  );

/** `work(folder)` in a new scratch folder, removed afterwards. */
export function scratch(prefix: string, work: (folder: string) => void): void {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  try {
    work(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
