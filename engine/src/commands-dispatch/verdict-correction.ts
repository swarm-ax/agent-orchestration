// Proof that the correction cycle is off (`post_cap_fix_review`), which Python reads from the
// preferences, the checkout's policy and the policy of the pull request's target.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { checkoutForgeRemotes } from "../commands/landing/forge/remotes.ts";
import { gatherTarget } from "../commands/landing/target-gather.ts";
import { git } from "../commands/ledger/log-repo.ts";
import { policyAtCommit } from "../commands/review/policy-at-commit.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { checkoutGit } from "../core/git-checkout.ts";
import { isAscii, pyStrip } from "./pycompat.ts";
import { Defer, deferNow, flagValue, type DispatchEnv, type readArgs } from "./result.ts";

// What the target's policy could say that this pass does not model.
const UNMODELLED = ["post_cap_fix_review", "skill-version"];

/** Defers unless neither the preferences nor any policy the target could be read from turn the
 * correction cycle on. Python reads the target's policy from a fetched ref, or asks the remote. */
export function requireNoCorrection(
  assets: YamlMap,
  env: DispatchEnv,
  args: ReturnType<typeof readArgs>,
): string | undefined {
  // An explicit null is not "never": Python refuses it.
  const mode = preference(assets, "review.post_cap_fix_review");
  if (mode !== undefined && mode !== "never") deferNow("the correction cycle needs Python");
  const where = { cwd: env.repoRoot, env: env.env ?? deferNow("no environment") };
  const remotes = git(where, ["remote"]).stdout.split("\n").filter(Boolean);
  const unknown = (name: string): boolean => {
    const prefix = `refs/remotes/${name}/`;
    const sym = git(where, ["symbolic-ref", "--quiet", `${prefix}HEAD`]);
    const target = pyStrip(sym.stdout);
    return (
      sym.code !== 0 ||
      !isAscii(target) ||
      !target.startsWith(prefix) ||
      target.length === prefix.length
    );
  };
  if (remotes.some(unknown)) deferNow("a default branch Python would ask the remote for");
  const readGit = checkoutGit({ cwd: env.repoRoot, env: where.env });
  const noNetwork = (): never => {
    throw new Defer("target needs Python");
  };
  const redirects: string[] = [];
  const target = gatherTarget({
    root: env.repoRoot,
    git: readGit,
    assets,
    a: {
      ref: flagValue(args, "--ref"),
      base: flagValue(args, "--base"),
      head: flagValue(args, "--head"),
    },
    state: null,
    snapshotTip: noNetwork,
    ports: {
      lsRemote: noNetwork,
      readState: noNetwork,
      forgeRemotes: (repo, names) => checkoutForgeRemotes(readGit, repo, names),
      tipPolicy: (tip) => {
        const policy = policyAtCommit(env.repoRoot, tip, readGit);
        const prod = policy.fields.get("Prod-remote");
        if (prod !== undefined) redirects.push(prod);
        // Python holds on a field it cannot read, so no error is modelled here.
        if (
          policy.errors.length > 0 ||
          [...policy.fields].some(([key, value]) =>
            UNMODELLED.some((word) => `${key} ${value}`.toLowerCase().includes(word)),
          )
        )
          throw new Defer("target policy needs Python");
        return {
          errors: [],
          invalidFields: [],
          sourceRel: policy.source ?? null,
          fields: {},
          parsed: prod === undefined ? {} : { "Prod-remote": prod },
          warnings: [],
          skillHold: null,
        };
      },
    },
  });
  for (const name of [".agents/orchestration.md", "AGENTS.md"]) {
    let text = "";
    try {
      text = readFileSync(join(env.repoRoot, name), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") deferNow("unreadable repo policy");
    }
    const folded = text.toLowerCase();
    if (UNMODELLED.some((word) => folded.includes(word)))
      deferNow("the checkout policy may turn the correction cycle on");
  }
  if (redirects.length > 0 && target.tip === null) deferNow("the Prod-remote target is unknown");
  return target.tip ?? undefined;
}
