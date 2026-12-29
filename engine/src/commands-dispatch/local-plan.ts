import { repoAliases } from "../commands/landing/identity.ts";
import { watchPlainGit } from "../commands/review/git-watch.ts";
import { planOverlap, planRange, planRows, planSha } from "../commands/review/plan-overlap.ts";
import type { YamlMap } from "../core/entry.ts";
import { checkoutGit } from "../core/git-checkout.ts";
import { rowToPyObject, type LedgerEntry, type ReadJournal } from "./dispatch-ledger.ts";
import { deferNow, type DispatchEnv, flagValue, localPlanEvent, type readArgs } from "./result.ts";

/** Only a reviewed local implementation on the effective base can hold dispatch.
 * The plan can belong to any project, including a different checkout's. */
export function requireNoLocalPlan(
  entries: readonly LedgerEntry[],
  args: ReturnType<typeof readArgs>,
  env: DispatchEnv,
  journal: ReadJournal,
  assets: YamlMap,
): void {
  const candidates = candidateBases(entries);
  if (!candidates.size) return;

  try {
    const vars = env.env ?? deferNow("local plan");
    const read = checkoutGit({ cwd: env.repoRoot, env: vars });
    const git: typeof read = (argv) => {
      const result = read(argv);
      if (result.code !== 0 && !(argv[1] === "--is-ancestor" && result.code === 1))
        deferNow("local plan");
      return result;
    };
    const base = flagValue(args, "--base");
    const head = flagValue(args, "--head");
    // Python lists all remote HEADs, even those without a configured remote.
    if (base === undefined && head === undefined)
      watchPlainGit(journal, env.repoRoot, vars, { mode: "refs" });
    const range = planRange({ base, head }, git);
    if (!range) return;
    if (base === undefined && !candidates.has(range[0])) return;
    watchPlainGit(journal, env.repoRoot, vars, { mode: "identity", requireFullHistory: true });
    // Python can replace a supplied base with the merge base before checking the plan.
    if (base !== undefined && git(["merge-base", "--is-ancestor", range[0], range[1]]).code !== 0)
      deferNow("local plan");
    if (!candidates.has(range[0])) return;

    const aliases = repoAliases(assets);
    const rows = rowsOnBase(entries, range[0], aliases);
    const supplied = { base: range[0], head: range[1] };
    if (planOverlap(rows, undefined, supplied, aliases, git)) deferNow("local plan");
  } catch {
    deferNow("local plan");
  }
}

/** Bases where a local implementation was followed by a local review. */
function candidateBases(entries: readonly LedgerEntry[]): Set<string> {
  const bases = new Set<string>();
  const candidates = new Set<string>();
  for (const { row } of entries) {
    const event = localPlanEvent(row);
    if (!event) continue;
    const base = planSha(row.base);
    const head = planSha(row.head);
    if (base === undefined || head === undefined || base === head) continue;
    if (event === "implementation") bases.add(base);
    else if (bases.has(base)) candidates.add(base);
  }
  return candidates;
}

function rowsOnBase(
  entries: readonly LedgerEntry[],
  base: string,
  aliases: ReturnType<typeof repoAliases>,
): ReturnType<typeof planRows> {
  const rows = planRows(aliases);
  for (const { row } of entries) {
    if (row.event === "identity-correction") deferNow("local plan");
    const event = localPlanEvent(row);
    if (!event || planSha(row.base) !== base) continue;
    const list = event === "implementation" ? rows.works : rows.reviews;
    const before = list.length;
    rows.visit(rowToPyObject(row));
    // A row we cannot project could change the identity or the reviewed chain.
    if (list.length === before || row.component !== undefined) deferNow("local plan");
  }
  return rows;
}
