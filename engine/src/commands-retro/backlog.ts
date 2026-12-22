import { dirname, join, resolve } from "node:path";

import { isAbsent } from "../commands/shared/sandbox.ts";
import { pythonRegex } from "../parity/regex.ts";
import { flagText, parseFlags, type Spec } from "./argv.ts";
import { PLAIN_REPO } from "./retro-check.ts";
import { realPathOf, requireEmptySandbox } from "./sandbox.ts";
import { deferNow, guarded, handled, type RetroCommandResult, type RetroEnv } from "./types.ts";

const BACKLOG: Spec = {
  command: "backlog",
  usageTail: "",
  valued: { "--repo": null, "--plan": null },
  switches: [],
  required: ["--repo"],
  exclusive: [],
};

/** A plan name that `_item_path` turns into `<plans dir>/<name>.md`. */
const PLAN_SLUG = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.md)?\Z`);

/** Python `shlex.quote`. */
const SAFE = pythonRegex(String.raw`^[A-Za-z0-9_@%+=:,./-]+\Z`);
const quote = (text: string): string =>
  SAFE.test(text) ? text : `'${text.replaceAll("'", `'"'"'`)}'`;

/**
 * `orch.py backlog` in a sandbox without assets, ledger, plans, git or checkout policy: the
 * missing `--repo` usage error, the empty ranking, and the refusal for a plan that is not there.
 * A plan file in the working directory, other flags and every real plan or ledger defer.
 */
export function runBacklog(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  return guarded(() => {
    const flags = parseFlags(BACKLOG, argv);
    requireEmptySandbox(env);
    const repo = flagText(flags, "--repo") ?? "";
    if (!PLAIN_REPO.test(repo)) return deferNow("repository name needs normalising");
    const plan = flagText(flags, "--plan");
    if (plan === undefined) return handled(0, ["action: none"]);
    if (!PLAN_SLUG.test(plan) || !isAbsent(resolve(env.cwd, plan)))
      return deferNow("plan name needs the plan lookup");
    const file = plan.endsWith(".md") ? plan : `${plan}.md`;
    const path = realPathOf(join(dirname(resolve(env.cwd, env.assetsPath)), "plans", file));
    const rerun = ["orch.py", "backlog", "--repo", repo, "--plan", plan].map(quote).join(" ");
    return handled(1, [`action: restore access to plan ${quote(path)}; rerun ${rerun}`]);
  });
}
