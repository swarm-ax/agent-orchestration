// `escalate --repo`, as Python reads it (`_normalize_checkout`, orch_cli.py). argparse takes the
// option for `--repo-name`, and a value that names a directory is the checkout instead.
import { realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { resolve, sep } from "node:path";

import { git, toplevel } from "../commands/ledger/log-repo.ts";
import { expandUser, pyJoin, pyNormpath } from "../commands/shared/paths.ts";
import { text, type Flags } from "./argv.ts";
import { deferNow, type EscalationPlace, type RoutingEnv } from "./types.ts";

const NO_USER = "fatal: failed to expand user dir in: ";

/** `os.path.isdir`: a path it cannot read is none. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The home of a named user. Git asks the system for it as Python does, and says when there is none. */
function otherHome(value: string, { cwd, env }: RoutingEnv): string | undefined {
  const read = ["-c", `ao.path=${value}`, "config", "--path", "--get", "ao.path"];
  const found = git({ cwd, env: { ...env, LC_ALL: "C" } }, read);
  if (found.code === 0) return found.stdout.slice(0, -1);
  return found.code === 128 && found.stderr.startsWith(NO_USER)
    ? undefined
    : deferNow("the home of a user needs Python");
}

/** The directory a `--repo` value names, as Python expands it; `theirs` in another user's home. */
function directoryOf(
  value: string,
  env: RoutingEnv,
): { path?: string; theirs: boolean; read?: () => boolean } {
  const home = value.startsWith("~") ? (env.env.HOME ?? userInfo().homedir) : undefined;
  const ours = expandUser(value, home);
  const path = ours ?? otherHome(value, env);
  if (path === undefined || path === "") return { theirs: false };
  const read = () => isDirectory(pyJoin(env.cwd, path));
  return { ...(read() ? { path } : {}), theirs: ours === undefined, read };
}

/** Where the call runs: the checkout `--repo` names, else the caller's directory. */
export function escalationPlace(
  flags: Flags,
  argv: readonly string[],
  caller: RoutingEnv,
): EscalationPlace {
  let repo = text(flags, "--repo-name");
  let found: { path: string; theirs: boolean } | undefined;
  const checks: (() => boolean)[] = [];
  for (const [at, token] of argv.entries()) {
    const cut = token.indexOf("=");
    const flag = cut < 0 ? token : token.slice(0, cut);
    if (flag !== "--repo" && flag !== "--repo-name") continue;
    const value = cut < 0 ? (argv[at + 1] ?? "") : token.slice(cut + 1);
    const { path, theirs, read } =
      flag === "--repo" ? directoryOf(value, caller) : { theirs: false };
    if (read !== undefined) checks.push(() => read() === (path !== undefined));
    if (path === undefined) repo = value;
    else {
      found = { path, theirs };
      if (repo === value) repo = "";
    }
  }
  const unchanged = () => checks.every((check) => check());
  const typed = (flag: string) => (flags.has(flag) ? text(flags, flag) : undefined);
  const given = {
    checkout: found?.path,
    assets: typed("--assets"),
    catalog: typed("--catalog"),
    ledger: typed("--ledger"),
  };
  if (found === undefined) return { env: caller, repo, unchanged, given };
  if (found.theirs) return { env: caller, repo, unchanged, given, foreign: true };
  const cwd = checkoutDirectory(found.path, caller);
  return {
    // Every property in the order `escalationOptions` creates them: the native build needs one order.
    env: {
      cwd,
      assetsPath: resolve(caller.cwd, caller.assetsPath),
      repoRoot: cwd,
      env: caller.env,
      selectHooks: caller.selectHooks,
      selectCapture: caller.selectCapture,
      lockMeter: caller.lockMeter,
      ledgerPath:
        caller.ledgerPath === undefined ? undefined : resolve(caller.cwd, caller.ledgerPath),
      clock: caller.clock,
      lockBudget: caller.lockBudget,
    },
    repo,
    unchanged,
    given,
  };
}

/** The directory itself, under the spelling Git gives its root when a link leads to it. */
function checkoutDirectory(path: string, caller: RoutingEnv): string {
  const cwd = pyNormpath(pyJoin(caller.cwd, path));
  if (!isDirectory(cwd)) deferNow("escalation ref or checkout");
  const top = toplevel({ cwd, env: caller.env });
  const real = realpathSync.native(cwd);
  return top !== undefined && (real === top || real.startsWith(top + sep)) ? real : cwd;
}
