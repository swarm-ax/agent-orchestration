import { statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { git } from "../commands/ledger/log-repo.ts";
import { inputAdvisory, resolveScopeInput } from "../commands/review/scope-ref.ts";
import { text, type Flags } from "./argv.ts";
import { hostedOffers } from "./escalate-inputs.ts";
import { loadEscalationHost } from "./escalate-policy.ts";
import { writeError } from "./escalate-record.ts";
import { selectJournal, watchSelectCheckouts } from "./select-journal.ts";
import { deferNow, finish, ledgerFile, type RoutingEnv } from "./types.ts";

function watchCheckout(
  env: RoutingEnv,
  journal: ReturnType<typeof selectJournal>["journal"],
): void {
  const where = { cwd: env.cwd, env: env.env };
  const probe = () => git(where, ["rev-parse", "--show-toplevel"]);
  const top = probe();
  if (top.code === 128 && top.stderr.startsWith("fatal: not a git repository")) {
    journal.addCheck(() => {
      const current = probe();
      return current.code === top.code && current.stderr === top.stderr;
    });
    return;
  }
  if (top.code !== 0 || top.stdout.trim() !== env.cwd) deferNow("escalation ref or checkout");
  const checkout = watchSelectCheckouts(journal, [env.repoRoot], env);
  if (checkout !== undefined) deferNow(checkout);
}

export function escalationInputs(
  flags: Flags,
  env: RoutingEnv,
): { pairs: string[]; loaded: ReturnType<typeof loadEscalationHost> } {
  if (env.repoRoot !== env.cwd) deferNow("escalation ref or checkout");
  const journal = selectJournal();
  watchCheckout(env, journal.journal);
  const pairs = hostedOffers(flags);
  const loaded = loadEscalationHost(env, journal, text(flags, "--role"), () => {
    const path = ledgerFile(env, dirname(resolve(env.cwd, env.assetsPath)));
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory() === true)
      finish(writeError(text(flags, "--ledger") || path));
  });
  return { pairs, loaded };
}

export function escalationRef(
  flags: Flags,
  env: RoutingEnv,
  repo: string,
  label: string,
  numbered: boolean,
  argv: readonly string[],
): { changed: boolean; identity: Record<string, unknown>; advisory: string[] } | undefined {
  const raw = text(flags, "--ref");
  const full = flags.has("--full");
  const changed = raw !== label;
  if (!changed && !(full && numbered)) return undefined;
  const where = { cwd: env.cwd, env: env.env };
  const ref = resolveScopeInput(repo, raw, where, (args) => git(where, args), full);
  if (ref === undefined) deferNow("escalation ref or checkout");
  const advisory =
    full && ref.hasClaim && !ref.verified
      ? [inputAdvisory(ref, ["escalate", ...argv]).trimEnd()]
      : [];
  return { changed, identity: ref.identity, advisory };
}

export function escalationCapOptions(
  flags: Flags,
  env: RoutingEnv,
): {
  assets: string | true | undefined;
  ledger: string | true | undefined;
  dry: boolean;
  replay: boolean;
} {
  return {
    assets: flags.get("--assets"),
    ledger: flags.get("--ledger"),
    dry: flags.has("--dry-run"),
    replay:
      text(flags, "--now") !== "" &&
      text(flags, "--ledger") === "" &&
      text(flags, "--assets") === "" &&
      (env.env.AGENT_ORCHESTRATION_ASSETS ?? "") === "",
  };
}
