import { existsSync } from "node:fs";
import { dirname } from "node:path";

import { aliasRepo, repoAliases, repoKey } from "../commands/landing/identity.ts";
import { logCheckoutRepo } from "../commands/ledger/log-repo.ts";
import { loadDispatchLedger, watchDispatchGit } from "./dispatch-ledger.ts";
import { expectedSettings } from "./expected-settings.ts";
import { observedFile } from "./observed-input.ts";
import {
  checkDispatchPause,
  openDispatchJournal,
  prepareReceiptInput,
  receiptAssets,
  requireNoLocalPlan,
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

function expectation(args: Args): "implementer" | "reviewer" | "orchestrator" {
  const role = flagValue(args, "--role") ?? "implementer";
  if (role !== "implementer" && role !== "reviewer" && role !== "orchestrator")
    deferNow("dispatch role");
  return role;
}

/** A named repository that is the checkout's own changes nothing; Python scopes any other by it. */
function requireOwnRepo(
  args: Args,
  ref: string,
  repo: string,
  aliases: ReturnType<typeof repoAliases>,
): void {
  const name = flagValue(args, "--repo-name") ?? "";
  if (name === "") return;
  if (ref.startsWith("#") || aliasRepo(repoKey(name), aliases) !== repo)
    deferNow("--repo-name names another repository");
}

function prepare(input: Args, env: DispatchEnv, hooks?: DispatchHooks) {
  const args = { flags: new Map(input.flags), positionals: input.positionals };
  const ref = flagValue(args, "--ref") ?? "";
  if (args.positionals.length || !ref || ref.length > 160) deferNow("dispatch arguments");
  const role = expectation(args);
  let cachedExpected: ReturnType<typeof expectedSettings> | undefined;
  const readExpected = () => (cachedExpected ??= expectedSettings(args, env));
  const vars = env.env ?? deferNow("no environment");
  const prepared = prepareReceiptInput(
    { ref, ledger: flagValue(args, "--ledger"), now: flagValue(args, "--now") },
    env,
  );
  const { assetsPath, home, ledger } = prepared;
  const journal = openDispatchJournal(
    prepared,
    env,
    observedFile(flagValue(args, "--observed"), env),
  );
  const assets = receiptAssets(env, assetsPath, flagValue(args, "--harness"), journal);
  checkDispatchPause(home, ref, journal);
  watchDispatchGit(journal, env.cwd, env.repoRoot, vars);
  const where = args.flags.has("--repo-dir") ? { ...env, cwd: env.repoRoot } : env;
  const aliases = repoAliases(assets);
  const repo = logCheckoutRepo({ cwd: where.cwd, env: vars }, aliases);
  if (repo === undefined) deferNow("repository identity");
  requireOwnRepo(args, ref, repo, aliases);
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
  // A local label names no forge change.
  if (subject.identity.kind !== "local")
    requireNoLocalPlan(view.entries, args, env, journal, assets);
  return {
    args,
    role,
    readExpected,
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
