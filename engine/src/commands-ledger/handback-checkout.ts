import { parseForgeItem } from "../commands/landing/forge-item.ts";
import { git, logCheckout, type Where } from "../commands/ledger/log-repo.ts";
import { reviewCheckoutRef } from "../commands/review/round-ref.ts";
import { strip } from "../core/yaml.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

/** Only Git and repository policy use this root. Report and ledger paths stay relative to cwd. */
export function handbackCheckout(env: LedgerEnv, repoDir: string): Where {
  const vars = env.env ?? deferNow("the caller's environment is unknown");
  const checkout = logCheckout(repoDir || ".", { cwd: env.cwd, env: vars });
  return checkout?.root ?? deferNow("repo-dir changed during handback");
}

/** Only a canonical forge item needs Git to decide its stored label. */
export function handbackRef(raw: string, checkout: () => Where): string {
  const label = strip(raw);
  if (parseForgeItem(label) === undefined) return cleanRef(label) ?? "item";
  const root = { ...checkout(), keepGitEnv: ["GIT_*"] };
  return reviewCheckoutRef((args) => git(root, args), label);
}

/**
 * Python records and looks up the cleaned or forge-verified ref; only a ref that is both as typed
 * is modelled here.
 */
export function requirePlainRef(ref: string): void {
  if (ref.includes("#") || ref.includes("://") || cleanRef(ref) !== ref)
    deferNow("receipt intake ref needs Python");
}
