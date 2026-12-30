// The range a `--final-review` call names, and the checkout `--repo-dir` names.
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { git } from "../commands/ledger/log-repo.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";

export const finalFlags = ["--repo-dir", "--base", "--head"];
const rangeOnlyFlags = ["--base", "--head"];

const SHA = pythonRegex(String.raw`^[0-9a-f]{40}\Z`);

type Args = ReturnType<typeof readArgs>;

/** The reviewed range of a `--final-review` call. */
export function finalRange(args: Args): { base: string; head: string } | undefined {
  if (!args.flags.has("--final-review")) return undefined;
  const [base, head] = [flagValue(args, "--base") ?? "", flagValue(args, "--head") ?? ""];
  if (!SHA.test(base) || !SHA.test(head)) deferNow("a final review needs the full range");
  return { base, head };
}

export function requireKeptBase(range: Pick<Slot, "base" | "head">, env: DispatchEnv): void {
  const where = { cwd: env.repoRoot, env: env.env ?? deferNow("no environment") };
  const merge = git(where, ["--no-replace-objects", "merge-base", "--all", range.base, range.head]);
  if (merge.code !== 0 || merge.stdout.trim() !== range.base) deferNow("Python resolves the base");
}

/** The environment of the checkout `--repo-dir` names, which must be its top level.
 * `receiptPins`: a receipt is read next, and its range answers an incomplete one. */
export function finalCheckout(args: Args, env: DispatchEnv, receiptPins = false): DispatchEnv {
  const named = flagValue(args, "--repo-dir");
  const unread = receiptPins && args.flags.has("--final-review");
  if (!unread && finalRange(args) === undefined) {
    if (rangeOnlyFlags.some((name) => args.flags.has(name)))
      deferNow("a range without a final review");
  }
  if (named === undefined) return env;
  if (named === "" || named.startsWith("~")) deferNow("repository directory form");
  const root = resolve(env.cwd, named);
  const where = { cwd: root, env: env.env ?? deferNow("no environment") };
  if (git(where, ["rev-parse", "--show-toplevel"]).stdout.trim() !== root)
    deferNow("--repo-dir is not the top of a checkout");
  if (kernelPath(isAbsolute(named) ? named : `${env.cwd}/${named}`) !== kernelPath(root))
    deferNow("--repo-dir crosses a symlink");
  return { ...env, repoRoot: root };
}

function kernelPath(path: string): string {
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch {
    return deferNow("--repo-dir does not resolve");
  }
  return real.includes("\uFFFD") ? deferNow("--repo-dir is not exact text") : real;
}

export type Slot = { base: string; head: string; run: string; selection: string };
/** An answer that is not a pass. A `locked` one is Python's second look, under the reviews lock. */
export type Stop = { exitCode: number; text: string; locked: boolean };
