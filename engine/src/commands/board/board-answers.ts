// What `_project_board` adds for the rows that wait on the owner, and the `decide` command of
// `_decide_action`.
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { shellQuote } from "../../supervision/text.ts";
import type { Parsed } from "./args.ts";
import {
  decisionIndex,
  decisionMatches,
  knownAnswer,
  type Answer,
  type Peer,
} from "./board-decisions.ts";
import type { Plan, Row } from "./board-plans.ts";

/** `_decide_action` of the board: the command that reuses a recorded answer. */
function decideCommand(parsed: Parsed, path: string, row: Row, answer: Answer): string {
  const mine = parsed.flags.get("--mine");
  const source = typeof mine === "string" ? ["--source", mine] : [];
  const given = parsed.flags.get("--plans-dir");
  const preserved = typeof given === "string" ? ["--plans-dir", given] : [];
  const flags = [...source, "--reuse", answer.key, ...preserved];
  const target = [path, row.id, answer.text];
  const words = answer.text.startsWith("-") ? [...flags, "--", ...target] : [...target, ...flags];
  return ["orch.py", "decide", ...words].map(shellQuote).join(" ");
}

/** What `_project_board` adds to a row that waits on the owner. */
export type Asked = { peers: Peer[]; reuse?: string; earlier?: string };
/** A plan on the board and the absolute path of its file. */
type View = { plan: Plan; path: string };
type Answers = {
  asked: Map<Row, Asked>;
  /** The `decide` commands by row, and the rows per earlier day, in print order. */
  commands: Map<string, string>;
  days: Map<string, number>;
};

/** The pending rows' recorded answers: their `decide` commands, earlier days and related rows. */
export function answersOf(
  parsed: Parsed,
  all: readonly Plan[],
  views: readonly View[],
  pending: readonly { view: View; row: Row }[],
): Answers {
  const asked = new Map<Row, Asked>();
  const commands = new Map<string, string>();
  const days = new Map<string, number>();
  const [first] = pending;
  if (first === undefined) return { asked, commands, days };
  // Python indexes a file that two plan names reach once; open plans win over closed duplicates.
  const realCache = new Map<Plan, string>();
  const real = (plan: Plan): string => {
    let cached = realCache.get(plan);
    if (cached === undefined) {
      cached = realpathSync.native(join(dirname(first.view.path), plan.slug + ".md"));
      realCache.set(plan, cached);
    }
    return cached;
  };
  const open = new Set(views.map((view) => view.plan));
  const byReal = new Map<string, Plan>();
  for (const plan of open) {
    const key = real(plan);
    if (!byReal.has(key)) byReal.set(key, plan);
  }
  for (const plan of all) {
    if (open.has(plan)) continue;
    const key = real(plan);
    if (!byReal.has(key)) byReal.set(key, plan);
  }
  const index = decisionIndex([...byReal.values()]);
  for (const { view, row } of pending) {
    const matches = decisionMatches(index, view.plan, row, real);
    const { answer, earlier } = knownAnswer(row, matches);
    const entry: Asked = { peers: matches };
    if (answer !== undefined) {
      entry.reuse = answer.text;
      commands.set(`${row.id} ${view.plan.slug}`, decideCommand(parsed, view.path, row, answer));
    } else if (earlier !== undefined) {
      entry.earlier = earlier;
      days.set(earlier, (days.get(earlier) ?? 0) + 1);
    }
    asked.set(row, entry);
  }
  return { asked, commands, days };
}
