import { repoOf } from "../commands/ledger/log-repo.ts";
import { get } from "../commands/retro/ledger.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

export type Vars = Readonly<Record<string, string | undefined>>;

const scopeRefusal = "pass the same --ref and repository used for select";

/**
 * `require_shorthand_receipt_scope`: a bare `#N` receipt binds only the ref and repository it was
 * selected for. Before this check Python reads review history (worker roles), a reviewed range and
 * the orchestrator context, so those inputs defer, as do repository aliases and any repository the
 * port cannot derive exactly.
 */
export function shorthandScope(
  receipt: Readonly<Record<string, unknown>>,
  ref: string,
  events: readonly unknown[],
  assets: YamlMap,
  env: DispatchEnv,
  vars: Vars | undefined,
): string | undefined {
  if (get(receipt, "exact_shorthand") !== true) return undefined;
  const range = [get(receipt, "base"), get(receipt, "head")];
  const reviewed = events.some((event) => event === "review-round" || event === "review-cap");
  if (
    reviewed ||
    get(receipt, "role") === "orchestrator" ||
    range.some((end) => (end ?? null) !== null)
  )
    deferNow("review state needs Python");
  if (get(receipt, "ref") !== ref) return scopeRefusal;
  if (preference(assets, "ledger.repo_aliases") !== undefined) deferNow("repository aliases");
  if (vars === undefined) deferNow("environment unknown");
  return repoOf("", { cwd: env.cwd, env: vars }) === get(receipt, "repo")
    ? undefined
    : scopeRefusal;
}
