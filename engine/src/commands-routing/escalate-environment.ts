import { statSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";

import { git } from "../commands/ledger/log-repo.ts";
import { inputAdvisory, resolveScopeInput } from "../commands/review/scope-ref.ts";
import { text, type Flags } from "./argv.ts";
import { hostedOffers } from "./escalate-inputs.ts";
import { loadEscalationHost } from "./escalate-policy.ts";
import { writeError } from "./escalate-record.ts";
import { selectJournal, watchSelectCheckouts } from "./select-journal.ts";
import { deferNow, finish, ledgerFile, type EscalationPlace, type RoutingEnv } from "./types.ts";

export { labelledItem, requireProvenClaim, requireTypedLabel } from "./escalate-ref.ts";

/** Watches the checkout that holds the working directory, and returns its root as Python reads it. */
function watchCheckout(
  env: RoutingEnv,
  journal: ReturnType<typeof selectJournal>["journal"],
  given: boolean,
): string {
  const where = { cwd: env.cwd, env: env.env };
  const probe = () => git(where, ["rev-parse", "--show-toplevel"]);
  const top = probe();
  // Python takes a given directory itself whenever Git names no root, as in a bare repository.
  if (top.code === 128 && (given || top.stderr.startsWith("fatal: not a git repository"))) {
    journal.addCheck(() => {
      const current = probe();
      return current.code === top.code && current.stderr === top.stderr;
    });
    return env.cwd;
  }
  const root = top.stdout.trim();
  const inside = env.cwd === root || env.cwd.startsWith(root + sep);
  if (top.code !== 0 || root === "" || !inside) deferNow("escalation ref or checkout");
  const checkout = watchSelectCheckouts(journal, [root], env);
  if (checkout !== undefined) deferNow(checkout);
  // A checkout created between the root and the working directory would move the root.
  if (root !== env.cwd) journal.addCheck(() => probe().stdout === top.stdout);
  return root;
}

export function escalationInputs(
  flags: Flags,
  place: EscalationPlace,
): { pairs: string[]; loaded: ReturnType<typeof loadEscalationHost>; env: RoutingEnv } {
  const { env: caller, given } = place;
  if (caller.repoRoot !== caller.cwd) deferNow("escalation ref or checkout");
  const journal = selectJournal();
  journal.journal.addCheck(place.unchanged);
  const root = watchCheckout(caller, journal.journal, given.checkout !== undefined);
  const env = { ...caller, repoRoot: root };
  const pairs = hostedOffers(flags);
  const loaded = loadEscalationHost(env, journal, text(flags, "--role"), () => {
    const path = ledgerFile(env, dirname(resolve(env.cwd, env.assetsPath)));
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory() === true)
      finish(writeError(text(flags, "--ledger") || path));
  });
  return { pairs, loaded, env };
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
