import { orchCommand } from "../commands/landing/command.ts";
import { git } from "../commands/ledger/log-repo.ts";
import { pythonRegex } from "../parity/regex.ts";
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
import { requireAttempt, scanItem } from "./verdict-state.ts";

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
  if (
    capped(
      history.rounds,
      { repo: checked.subject.repo, ref: checked.subject.ref },
      budgetOptions(accepted.assets, env),
    )
  )
    deferNow("the pull request is at its review cap");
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
  const selection = flagValue(args, "--selection") ?? "";
  const options: Record<string, unknown> = {
    ref: flagValue(args, "--ref"),
    current_harness: flagValue(args, "--harness"),
  };
  for (const name of ["repo_dir", "assets", "catalog", "ledger"])
    options[name] = flagValue(args, `--${name.replaceAll("_", "-")}`);
  const command = orchCommand(
    options,
    "dispatch-check",
    [
      "--ref",
      ref,
      `--selection=${selection}`,
      "--observed",
      flagValue(args, "--observed") ?? `${selection}.json`,
    ],
    ["repo_dir", "assets", "catalog", "ledger"],
  );
  return handled(1, [action(`run ${command}`)]);
}
