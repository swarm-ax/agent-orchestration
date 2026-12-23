/** What `handback` and `report` read from the caller's checkout, under the caller's environment. */
import { isAbsolute, join } from "node:path";

import { landingRemoteRepo } from "../commands/landing/forge/remotes.ts";
import { readIfPresent } from "../commands/ops/files.ts";
import { gitEnv, loadPolicy, runGit, spawnTextExec, type PolicyFile } from "../core/entry.ts";
import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

const REPO = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);
/** `_suspicious_repo`: a directory name of a disposable checkout, not a repository. */
const SUSPICIOUS = pythonRegex(
  String.raw`^unknown\Z|^\.|^t3-[a-f0-9]{6,}\Z|^wt(?:-|\Z)|-[a-f0-9]{8,}\Z`,
  "i",
);

/** A read-only Git answer from `cwd`, or undefined when Git refuses. */
export function gitAnswer(
  env: LedgerEnv,
  cwd: string,
  args: readonly string[],
): string | undefined {
  const caller = env.env ?? deferNow("the caller's environment is unknown");
  // Python hands Git the whole environment; defer on a `GIT_*` variable the engine would drop.
  const passed = gitEnv(caller);
  if (Object.keys(caller).some((name) => name.startsWith("GIT_") && !(name in passed)))
    deferNow("GIT_* variables need Python");
  // A relative selector names another repository once Python moves to the checkout root.
  for (const name of ["GIT_DIR", "GIT_WORK_TREE"])
    if (caller[name] !== undefined && !isAbsolute(caller[name]))
      deferNow("relative Git selectors need Python");
  const run = runGit(spawnTextExec, args, { cwd, env: caller });
  return run.code === 0 ? strip(run.stdout) : undefined;
}

/** The checkout root, where Python runs every later Git query; undefined outside a checkout. */
export const checkoutRoot = (env: LedgerEnv): string | undefined =>
  gitAnswer(env, env.cwd, ["rev-parse", "--show-toplevel"]);

/** `_log_repo` for a checkout without a policy: the name its `origin` URL ends in. */
export function repoName(env: LedgerEnv): string {
  const top = checkoutRoot(env);
  if (top === undefined)
    return deferNow("a report appends to the ledger and resolves the checkout");
  const read = (file: PolicyFile): Uint8Array | undefined => {
    const body = readIfPresent(join(top, file), 1024 * 1024);
    return body === undefined ? undefined : Buffer.from(body);
  };
  if (loadPolicy(top, read).found) deferNow("the checkout declares an orchestration policy");
  const url = gitAnswer(env, top, ["config", "--get", "remote.origin.url"]) ?? "";
  const identity = url.includes("%") || url.includes("/.") ? null : landingRemoteRepo(url);
  const name = identity?.slice(identity.lastIndexOf("/") + 1) ?? "";
  if (!REPO.test(name) || SUSPICIOUS.test(name)) deferNow("repository name needs Python");
  return name;
}
