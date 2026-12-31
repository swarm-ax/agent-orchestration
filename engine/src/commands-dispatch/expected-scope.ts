import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import { logCheckoutRepo } from "../commands/ledger/log-repo.ts";
import type { YamlMap } from "../core/entry.ts";
import {
  type DispatchLedgerView,
  loadDispatchLedger,
  type ReadJournal,
  watchDispatchGit,
} from "./dispatch-ledger.ts";
import { requireNoPause } from "./pause-check.ts";
import {
  openDispatchJournal,
  plainLabel,
  prepareReceiptInput,
  receiptAssets,
} from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";
import { budgetOptions } from "./verdict-holds.ts";
import { requireFreshPull } from "./verdict-state.ts";
import { localSubjectOf, type Subject } from "./verdict-subject.ts";

type Scope = {
  assets: YamlMap;
  assetsPath: string;
  journal: ReadJournal;
  subject: Subject;
  vars: NonNullable<DispatchEnv["env"]>;
  view: DispatchLedgerView;
};

/** Implementer admission (the default without a receipt) for a bare local label. */
export function unboundScope(
  args: ReturnType<typeof readArgs>,
  ref: string,
  env: DispatchEnv,
): Scope {
  const vars = env.env ?? deferNow("state on disk");
  const paths = prepareReceiptInput(
    { ref, selection: "", ledger: undefined, now: flagValue(args, "--now") },
    env,
  );
  const journal = openDispatchJournal(paths, env);
  watchDispatchGit(journal, env.cwd, env.repoRoot, vars);
  const assets = receiptAssets(env, paths.assetsPath, flagValue(args, "--harness"));
  requireNoPause(`${paths.home}/plans`, ref, undefined, plainLabel(ref), undefined, journal);
  const aliases = repoAliases(assets);
  const repo = logCheckoutRepo(
    { cwd: env.repoRoot, env: vars },
    (name) => aliasRepo(name, aliases) ?? name,
  );
  if (repo === undefined) deferNow("repository name");
  const subject = localSubjectOf(ref, repo, assets, { ...env, cwd: env.repoRoot });
  const view = loadDispatchLedger(journal, paths.ledger, vars);
  if (view.malformed !== 0) deferNow("ledger line needs Python");
  const entries = view.entries.map(({ row, text }) => ({ row, text }));
  const history = requireFreshPull(entries, false, subject, budgetOptions(assets, env));
  if (history.round) deferNow("dispatch review history needs Python");
  return { assets, assetsPath: paths.assetsPath, journal, subject, vars, view };
}
