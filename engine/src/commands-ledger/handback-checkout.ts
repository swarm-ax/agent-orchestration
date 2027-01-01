import { parseForgeItem } from "../commands/landing/forge-item.ts";
import { unverified } from "../commands/ledger/attempt.ts";
import { itemOf, refForm } from "../commands/ledger/log-item.ts";
import { git, logCheckout, type Where } from "../commands/ledger/log-repo.ts";
import { reviewCheckoutRef } from "../commands/review/round-ref.ts";
import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import type { ReportRequest } from "./handback-report.ts";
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

const receiptNumber = pythonRegex(String.raw`^PR[- #]+([1-9][0-9]*)\Z`, "i");
export function receiptIdentity(request: ReportRequest, repo: string, checkout: Where): object {
  const raw = request.ref;
  const number = receiptNumber.exec(raw)?.[1];
  if (number !== undefined && !pythonRegex(String.raw`^PR-[1-9][0-9]*\Z`, "i").test(raw))
    return { ...unverified(number), item_kind: "pr" };
  const forge = refForm(request.flags, "complete", raw);
  return itemOf(forge, checkout, checkout, request.flags, repo, raw).item.own;
}
