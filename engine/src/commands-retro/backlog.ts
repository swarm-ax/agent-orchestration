import { dirname, join, resolve } from "node:path";

import { isAbsent } from "../commands/shared/sandbox.ts";
import { pythonRegex } from "../parity/regex.ts";
import { flagText, parseFlags, type Spec } from "./argv.ts";
import { readBacklog } from "./backlog-input.ts";
import { rankBacklog } from "./backlog-ranking.ts";
import { PLAIN_REPO } from "./retro-check.ts";
import { realPathOf, requireEmptySandbox } from "./sandbox.ts";
import { deferNow, guarded, handled, type RetroCommandResult, type RetroEnv } from "./types.ts";

const LEGACY: Spec = {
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

const RANKING: Spec = {
  ...LEGACY,
  valued: { "--repo": null, "--now": null },
  switches: ["--full"],
};
function ranking(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  const flags = parseFlags(RANKING, argv);
  const now = flagText(flags, "--now");
  const clock = now === undefined ? "" : " --now " + quote(now);
  const { issues, note, missing, unidentified } = rankBacklog(
    readBacklog(env, flagText(flags, "--repo") ?? "", now),
  );
  const notes = note ? [note] : [];
  if (missing.length)
    notes.push(
      `missing forge observation for ${missing.join(", ")}; run orch.py board --reconcile${clock}`,
    );
  if (unidentified.length)
    notes.push(
      `identify the repository for ${unidentified.join(", ")}; add qualified refs to a plan and run orch.py board --reconcile`,
    );
  const limit = flags.has("--full") ? issues.length : 10 - notes.length;
  const rows = issues.slice(0, limit).map((item) => item.line);
  if (issues.length > limit) rows.push(`… ${issues.length - limit} more (rerun with --full)`);
  const dispatch = issues.find((item) => item.dispatchable);
  rows.push(dispatch ? `action: dispatch #${dispatch.number} next` : "action: none");
  return handled(0, [...notes.map((line) => "note: " + line), ...rows]);
}

export function runBacklog(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  return guarded(() => {
    if (!argv.some((arg) => arg === "--plan" || arg.startsWith("--plan=")))
      return ranking(argv, env);
    const flags = parseFlags(LEGACY, argv);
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
  }, "backlog evidence needs Python");
}
