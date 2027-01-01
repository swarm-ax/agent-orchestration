// The range a `--final-review` call names, and the checkout `--repo-dir` names.
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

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

export function requireKeptBase(base: string, head: string, env: DispatchEnv): void {
  const where = { cwd: env.repoRoot, env: env.env ?? deferNow("no environment") };
  const merge = git(where, ["--no-replace-objects", "merge-base", "--all", base, head]);
  if (merge.code !== 0 || merge.stdout.trim() !== base) deferNow("Python resolves the base");
}

/** Python reads the policy of the named directory first, when it has one of its own. */
const ownsPolicy = (directory: string): boolean =>
  ["AGENTS.md", ".agents/orchestration.md"].some((name) => {
    try {
      return lstatSync(join(directory, name), { throwIfNoEntry: false }) !== undefined;
    } catch {
      return true;
    }
  });

/** The environment of the checkout `--repo-dir` names: the top level above that directory.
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
  const printed = git(where, ["rev-parse", "--show-toplevel"]).stdout;
  const top = printed.endsWith("\n") ? printed.slice(0, -1) : printed;
  if (top === "") deferNow("--repo-dir is not in a checkout");
  const real = kernelPath(root);
  // A `..` after a symlink names another directory for the kernel than for `abspath`.
  if (kernelPath(isAbsolute(named) ? named : `${env.cwd}/${named}`) !== real)
    deferNow("--repo-dir crosses a symlink");
  const realTop = kernelPath(top);
  // `GIT_WORK_TREE` can name a top level that does not hold the directory at all.
  if (real !== realTop && !real.startsWith(`${realTop}/`))
    deferNow("--repo-dir is outside its checkout");
  if (real !== realTop && ownsPolicy(root)) deferNow("--repo-dir has its own policy");
  if (args.flags.has("--final-review") && root !== top)
    deferNow("a final review from another spelling of the checkout");
  return { ...env, repoRoot: top };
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
