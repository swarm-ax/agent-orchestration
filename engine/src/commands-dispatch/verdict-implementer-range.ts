import { orchCommand } from "../commands/landing/command.ts";
import { git } from "../commands/ledger/log-repo.ts";
import { pythonRegex } from "../parity/regex.ts";
import { isAscii, isPrintable } from "./pycompat.ts";
import type { Accepted } from "./receipt-lookup.ts";
import {
  action,
  deferNow,
  flagValue,
  handled,
  type DispatchEnv,
  type DispatchResult,
  type readArgs,
  withoutPython,
} from "./result.ts";
import { budgetOptions, capped } from "./verdict-holds.ts";
import { requireKeptBase } from "./verdict-range.ts";
import { requireAttempt, scanItem } from "./verdict-state.ts";
import { ownPolicy } from "./verdict-subject.ts";

type Args = ReturnType<typeof readArgs>;
const fullSha = pythonRegex(String.raw`^[0-9a-f]{40}\Z`);

function requireUnavailableRange(args: Args, env: DispatchEnv): void {
  const base = flagValue(args, "--base") ?? "";
  const head = flagValue(args, "--head") ?? "";
  if (!fullSha.test(base) || !fullSha.test(head)) deferNow("a final review needs the full range");
  const where = { cwd: env.repoRoot, env: env.env ?? deferNow("no environment") };
  for (const sha of [base, head]) {
    const result = git(where, [
      "--no-replace-objects",
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${sha}^{commit}`,
    ]);
    if (result.code !== 128 || result.stderr.trim() !== "fatal: Needed a single revision")
      deferNow("the receipt names another range");
  }
}

// Only a proven supplied merge base avoids Python's target discovery and its possible output.
function requireKnownAncestor(args: Args, accepted: Accepted, env: DispatchEnv): void {
  const base = flagValue(args, "--base") ?? "";
  const head = flagValue(args, "--head") ?? "";
  if (!fullSha.test(base) || !fullSha.test(head)) deferNow("the receipt names another range");
  if (
    accepted.selectCount !== 0 ||
    accepted.view.malformed !== 0 ||
    accepted.row.ref_shadow !== undefined ||
    (!withoutPython() &&
      accepted.view.entries.some(({ row }) => row.event === "identity-correction"))
  )
    deferNow("the receipt names another range");
  const where = { cwd: env.repoRoot, env: env.env ?? deferNow("no environment") };
  for (const sha of [base, head]) {
    const result = git(where, [
      "--no-replace-objects",
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${sha}^{commit}`,
    ]);
    if (result.code !== 0 || result.stdout.trim() !== sha)
      deferNow("the receipt names another range");
  }
  const merge = git(where, ["--no-replace-objects", "merge-base", base, head]);
  if (merge.code !== 0 || merge.stdout.trim() !== base) deferNow("the receipt names another range");
}

function requireSafeHistory(args: Args, accepted: Accepted, env: DispatchEnv): void {
  const { row, view } = accepted;
  const plain = { flags: new Map(args.flags), positionals: args.positionals };
  plain.flags.delete("--final-review");
  if (!plain.flags.has("--worker-run")) plain.flags.set("--worker-run", "unused-run");
  const checked = requireAttempt(plain, accepted, env);
  if (checked.bound !== undefined || checked.workerScope === undefined || view.malformed !== 0)
    deferNow("receipt state needs Python");
  const caps: import("../commands/landing/forge/py-json.ts").PyObject[] = [];
  const history = scanItem(
    args.flags,
    view.entries.map(({ row: item, text }) => ({ row: item, text })),
    row.run_id,
    checked.workerScope,
    caps,
    true,
  );
  if (history.round || history.other || caps.length > 0) deferNow("review history needs Python");
  if (
    !withoutPython() &&
    view.entries.some(({ row: item }) => item.event === "identity-correction")
  )
    deferNow("identity corrections need Python");
  if (
    history.rounds.length > 1 ||
    history.rounds.some(
      (item) =>
        ["base", "head", "cap_decision", "cycle", "resolves", "supersedes", "invalidates"].some(
          (key) => item.has(key),
        ) || item.get("provider") !== row.provider_instance,
    )
  )
    deferNow("review history needs Python");
  // Python drops another repository's `Review-options`; this refusal is modelled only for its own.
  if (!ownPolicy(row.repo, accepted.assets, env, args.flags.has("--repo-dir")))
    deferNow("the receipt is for another repository");
  // Python validates the rounds, but refuses the range before it reads the cap.
  capped(
    history.rounds,
    { repo: checked.subject.repo, ref: checked.subject.ref },
    budgetOptions(accepted.assets, env),
  );
}

const FILES = ["repo_dir", "assets", "catalog", "ledger"];

/** The flags of the call as the namespace Python renders its retry commands from. */
export function callOptions(args: Args): Record<string, unknown> {
  const value = (name: string) => flagValue(args, `--${name.replaceAll("_", "-")}`);
  const values = ["ref", ...FILES].map((name) => [name, value(name)] as const);
  return { ...Object.fromEntries(values), current_harness: flagValue(args, "--harness") };
}

/** `retry_dispatch`: the call to repeat, with `range` added. */
function retryDispatch(args: Args, ref: string, range: string[]): DispatchResult {
  const selection = flagValue(args, "--selection") ?? "";
  const given = flagValue(args, "--observed") ?? "";
  const seen = given === "" ? `${selection}.json` : given;
  const rest = ["--ref", ref, ...range, `--selection=${selection}`, "--observed", seen];
  const command = orchCommand(callOptions(args), "dispatch-check", rest, FILES);
  return handled(1, [action(`run ${command}`)]);
}

/** Whether the final review's `--base/--head` differ from the pins in a way Python answers with
 * the receipt's range: it first resolves a complete pair whose commits are both here, and may
 * print and take another base when the one named is not their merge base. */
function movedRange(args: Args, row: Accepted["row"], env: DispatchEnv): boolean {
  const base = flagValue(args, "--base") ?? "";
  const head = flagValue(args, "--head") ?? "";
  if (base === row.base && head === row.head) return false;
  if (base === "" || head === "") return true;
  if (!fullSha.test(base) || !fullSha.test(head)) deferNow("the receipt names another range");
  const where = { cwd: env.repoRoot, env: env.env ?? deferNow("no environment") };
  const commits = [base, head].every((sha) => {
    const found = git(where, [
      "--no-replace-objects",
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${sha}^{commit}`,
    ]);
    return found.code === 0 && found.stdout.trim() === sha;
  });
  if (commits) requireKeptBase(base, head, env);
  return true;
}

/** The answer to a receipt that pins a range the call left out or moved from. Python refuses it
 * right after the lookup, before the role, the binding, the observation and any lock or write. */
export function rangeRetry(
  args: Args,
  { row }: Accepted,
  env: DispatchEnv,
): DispatchResult | undefined {
  const [base, head] = [row.base ?? null, row.head ?? null];
  if (base === null && head === null) return undefined;
  if (args.flags.has("--final-review") && (!base || !head || !movedRange(args, row, env)))
    return undefined;
  const ref = typeof row.ref === "string" && row.ref !== "" ? row.ref : flagValue(args, "--ref");
  if (
    typeof base !== "string" ||
    typeof head !== "string" ||
    !fullSha.test(base) ||
    !fullSha.test(head) ||
    ref === undefined ||
    !isAscii(ref) ||
    !isPrintable(ref)
  )
    return deferNow("a final range receipt");
  if ((flagValue(args, "--repo-name") ?? "") !== "") deferNow("repo name");
  return retryDispatch(args, ref, ["--final-review", "--base", base, "--head", head]);
}

export function mismatchedImplementerRange(
  args: Args,
  accepted: Accepted,
  env: DispatchEnv,
): DispatchResult | undefined {
  const { row } = accepted;
  if (
    row.role !== "implementer" ||
    !args.flags.has("--final-review") ||
    Boolean(row.base) ||
    Boolean(row.head)
  )
    return undefined;
  try {
    requireUnavailableRange(args, env);
    requireSafeHistory(args, accepted, env);
  } catch {
    requireKnownAncestor(args, accepted, env);
  }
  const ref =
    typeof row.ref === "string" && row.ref !== "" ? row.ref : (flagValue(args, "--ref") ?? "");
  return retryDispatch(args, ref, []);
}
