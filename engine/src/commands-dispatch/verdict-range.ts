// The range a `--final-review` call names, and the checkout `--repo-dir` names.
import { resolve } from "node:path";

import { git } from "../commands/ledger/log-repo.ts";
import { pythonRegex } from "../parity/regex.ts";
import { isPrintable, shellQuote } from "./pycompat.ts";
import type { Accepted } from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";
import { PULL } from "./verdict-subject.ts";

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

export function hasImplicitRange(args: Args): boolean {
  return !args.flags.has("--final-review") && rangeOnlyFlags.some((name) => args.flags.has(name));
}

/** Python infers final review from a complete receipt, before inspecting the observation. */
export function inferReceiptRange(args: Args, accepted: Accepted, ref: string): string | undefined {
  const { row, view } = accepted;
  if (!PULL.test(ref) || view.malformed !== 0 || args.flags.has("--repo-name"))
    deferNow("a range without a final review");
  const { base, head } = row;
  if (typeof base === "string" && SHA.test(base) && typeof head === "string" && SHA.test(head)) {
    // On any difference Python may resolve the supplied range using Git.
    if (flagValue(args, "--base") !== base || flagValue(args, "--head") !== head)
      deferNow("the receipt names another range");
    args.flags.set("--final-review", true);
    return undefined;
  }
  // Other ledger history can make identity admission stop Python before it reaches the retry.
  if ((base ?? null) !== null || (head ?? null) !== null || view.entries.length !== 1)
    deferNow("a range without a final review");
  return retryWithoutRange(args, row);
}

function retryWithoutRange(args: Args, row: Accepted["row"]): string {
  const ref = typeof row.ref === "string" && row.ref !== "" ? row.ref : flagValue(args, "--ref");
  const selection = row.run_id;
  if (typeof ref !== "string" || typeof selection !== "string")
    deferNow("a range without a final review");
  const parts = ["orch.py"];
  const harness = flagValue(args, "--harness");
  if (harness !== undefined && harness !== "") parts.push("--harness", harness);
  const observed = flagValue(args, "--observed");
  parts.push(
    "dispatch-check",
    "--ref",
    ref,
    "--selection=" + selection,
    "--observed",
    observed === undefined || observed === "" ? selection + ".json" : observed,
  );
  for (const key of ["--repo-dir", "--ledger"]) {
    const value = flagValue(args, key);
    if (value !== undefined) parts.push(key, value);
  }
  if (parts.some((part) => !isPrintable(part))) deferNow("a range without a final review");
  return "run " + parts.map(shellQuote).join(" ");
}

/** The environment of the checkout `--repo-dir` names, which must be its top level. */
export function finalCheckout(args: Args, env: DispatchEnv): DispatchEnv {
  const named = flagValue(args, "--repo-dir");
  finalRange(args);
  if (named === undefined) return env;
  if (named === "" || named.startsWith("~")) deferNow("repository directory form");
  const root = resolve(env.cwd, named);
  const where = { cwd: root, env: env.env ?? deferNow("no environment") };
  if (git(where, ["rev-parse", "--show-toplevel"]).stdout.trim() !== root)
    deferNow("--repo-dir is not the top of a checkout");
  return { ...env, repoRoot: root };
}

export type Slot = { base: string; head: string; run: string; selection: string };
