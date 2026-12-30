import { statSync } from "node:fs";

import { landingRemoteRepo } from "../commands/landing/forge/remotes.ts";
import { validRepoName, type Aliases } from "../commands/landing/identity.ts";
import { reviewCheckoutRepo } from "../commands/ledger/log-repo.ts";
import { deferNow } from "../commands/shared/result.ts";
import { checkoutGit } from "../core/git-checkout.ts";
import { strip } from "../core/yaml.ts";
import { openPolicy } from "../host/policy.ts";
import { forgeRepo, type BacklogIdentity } from "./identity.ts";

type PolicyContext = {
  where: Parameters<typeof reviewCheckoutRepo>[0];
  fields: ReturnType<typeof openPolicy>["fields"];
  git: ReturnType<typeof checkoutGit>;
};

function gitAt(cwd: string, env: Readonly<Record<string, string | undefined>>) {
  const git = checkoutGit({ cwd, env }, () => 5000);
  return (args: readonly string[]) => {
    const result = git(args);
    if (result.code >= 124 && result.code !== 128) deferNow("backlog Git read failed");
    return result;
  };
}

export function policyContext(
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
  explicit: boolean,
): PolicyContext {
  if (!statSync(dir).isDirectory()) deferNow("backlog policy directory needs Python");
  const checkout = gitAt(dir, env)(["rev-parse", "--show-toplevel"]);
  const top = checkout.code === 0 ? strip(checkout.stdout) : "";
  const root = !explicit && top !== "" ? top : dir;
  const policy = openPolicy(root);
  return {
    where: { cwd: root, env },
    fields: !policy.found && top !== "" && top !== root ? openPolicy(top).fields : policy.fields,
    git: gitAt(root, env),
  };
}

function githubOrigin(git: ReturnType<typeof checkoutGit>): string | null {
  const origin = git(["remote", "get-url", "origin"]);
  const remote = origin.code === 0 ? landingRemoteRepo(strip(origin.stdout)) : null;
  return remote !== null && remote.startsWith("github.com/") ? forgeRepo(remote.slice(11)) : null;
}

export function checkoutOrigin(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const root = gitAt(cwd, env)(["rev-parse", "--show-toplevel"]);
  return githubOrigin(gitAt(root.code === 0 ? strip(root.stdout) : cwd, env));
}

export function policyIdentity(
  context: PolicyContext,
  identity: BacklogIdentity,
  aliases: Aliases,
): { repo: string | null; forge: string | null } {
  const { fields, git, where } = context;
  const forge = githubOrigin(git);
  const named = fields.get("Repo-name");
  if (named !== undefined && validRepoName(named))
    return { repo: identity.repository(named), forge };
  const name = reviewCheckoutRepo(where, aliases);
  if (name === undefined) deferNow("backlog checkout identity needs Python");
  return { repo: identity.repository(name), forge };
}
