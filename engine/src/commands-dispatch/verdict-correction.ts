// Proof that the correction cycle is off (`post_cap_fix_review`), which Python reads from the
// preferences, the checkout's policy and the policy of the pull request's target.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { git } from "../commands/ledger/log-repo.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { policyLines, policyVersions, type GitQuery } from "../host/other-items.ts";
import { isAscii, pyStrip } from "./pycompat.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

export type { GitQuery };

// What the target's policy could say that this pass does not model.
const UNMODELLED = ["post_cap_fix_review", "skill-version"];

/** Defers unless neither the preferences nor any policy the target could be read from turn the
 * correction cycle on. Python reads the target's policy from a fetched ref, or asks the remote. */
export function requireNoCorrection(assets: YamlMap, env: DispatchEnv, queries?: GitQuery[]): void {
  // An explicit null is not "never": Python refuses it.
  const mode = preference(assets, "review.post_cap_fix_review");
  if (mode !== undefined && mode !== "never") deferNow("the correction cycle needs Python");
  const where = { cwd: env.repoRoot, env: env.env ?? deferNow("no environment") };
  const run = (argv: readonly string[]) => {
    const res = git(where, argv);
    queries?.push({ where, argv, code: res.code, stdout: res.stdout });
    return res;
  };
  const remotes = run(["remote"]).stdout.split("\n").filter(Boolean);
  const unknown = (name: string): boolean => {
    const prefix = `refs/remotes/${name}/`;
    const sym = run(["symbolic-ref", "--quiet", `${prefix}HEAD`]);
    const target = pyStrip(sym.stdout);
    return (
      sym.code !== 0 ||
      !isAscii(target) ||
      !target.startsWith(prefix) ||
      target.length === prefix.length
    );
  };
  if (remotes.some(unknown)) deferNow("a default branch Python would ask the remote for");
  const { blobs, linked } = policyVersions(where, queries);
  if (linked || policyLines(where, blobs, UNMODELLED, queries).length > 0)
    deferNow("a policy version may turn the correction cycle on");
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
}
