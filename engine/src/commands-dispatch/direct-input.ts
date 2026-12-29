import { existsSync } from "node:fs";
import { dirname } from "node:path";

import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import { logCheckoutRepo } from "../commands/ledger/log-repo.ts";
import { loadDispatchLedger, watchDispatchGit } from "./dispatch-ledger.ts";
import { isAscii, isProviderModelEffort } from "./pycompat.ts";
import {
  checkDispatchPause,
  openDispatchJournal,
  prepareReceiptInput,
  receiptAssets,
} from "./receipt-lookup.ts";
import {
  deferNow,
  type DispatchEnv,
  type DispatchHooks,
  flagValue,
  type readArgs,
} from "./result.ts";
import { selectAncestors, workerSubject } from "./verdict-state.ts";
type Args = ReturnType<typeof readArgs>;

function expectation(args: Args) {
  const expected = flagValue(args, "--expected") ?? "";
  const rung = expected.endsWith(",default") ? expected.slice(0, -8) : expected;
  if (!isAscii(rung) || rung.includes(",") || !isProviderModelEffort(rung))
    deferNow("expected settings");
  const role = flagValue(args, "--role");
  if (role !== undefined && role !== "implementer" && role !== "reviewer")
    deferNow("dispatch role");
  if (args.flags.has("--final-review") && role !== "reviewer") deferNow("final reviewer");
  return {
    rung,
    service_tier: "default",
    role,
    complexity: flagValue(args, "--complexity"),
    risk: flagValue(args, "--risk"),
  } as const;
}

function prepare(input: Args, env: DispatchEnv, hooks?: DispatchHooks) {
  const args = { flags: new Map(input.flags), positionals: input.positionals };
  const ref = flagValue(args, "--ref") ?? "";
  const file = flagValue(args, "--observed");
  if (
    args.positionals.length ||
    !ref ||
    ref.length > 160 ||
    (args.flags.has("--observed") && (file === undefined || file === "")) ||
    args.flags.has("--repo-name")
  )
    deferNow("dispatch arguments");
  const expected = expectation(args);
  const vars = env.env ?? deferNow("no environment");
  const prepared = prepareReceiptInput(
    { ref, ledger: flagValue(args, "--ledger"), now: flagValue(args, "--now") },
    env,
  );
  const { assetsPath, home, ledger } = prepared;
  const journal = openDispatchJournal(
    prepared,
    env,
    file === undefined || file === "-" ? undefined : file,
  );
  const assets = receiptAssets(env, assetsPath);
  checkDispatchPause(home, ref, journal);
  watchDispatchGit(journal, env.cwd, env.repoRoot, vars);
  const where = args.flags.has("--repo-dir") ? { ...env, cwd: env.repoRoot } : env;
  const aliases = repoAliases(assets);
  const repo = logCheckoutRepo(
    { cwd: where.cwd, env: vars },
    (name) => aliasRepo(name, aliases) ?? name,
  );
  if (repo === undefined) deferNow("repository identity");
  const tip: { value?: string } = {};
  const ancestry = selectAncestors(
    { cwd: env.repoRoot, env: vars },
    assets,
    () => tip.value,
    journal,
  );
  const subject = workerSubject(ref, repo, assets, where, ancestry);
  hooks?.onLedgerRead?.(false);
  const view = loadDispatchLedger(journal, ledger, vars);
  if (
    view.malformed !== 0 ||
    !existsSync(dirname(view.real)) ||
    (view.archived === true && !existsSync(view.real))
  )
    deferNow("dispatch ledger");
  return {
    args,
    expected,
    vars,
    assets,
    assetsPath,
    ref,
    repo,
    subject,
    view,
    journal,
    tip,
    ancestry,
  };
}
export function directInput(
  input: Args,
  env: DispatchEnv,
  hooks?: DispatchHooks,
): ReturnType<typeof prepare> {
  return prepare(input, env, hooks);
}
