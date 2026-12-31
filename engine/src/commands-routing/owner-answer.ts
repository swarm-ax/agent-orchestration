// _selection_owner_answer precedes the review cap and receipt locks.
import { watchPlansDir } from "../commands-dispatch/host-watch.ts";
import { cellOf, extraColumns } from "../commands/plans/item-meta.ts";
import { decisionKeys, forgeRepo, planRepo } from "../commands/plans/plan-fields.ts";
import { requireDecisionText, scanPlanText, type Plan } from "../commands/plans/plan-file.ts";
import { validPrefixes } from "../commands/plans/state-prefixes.ts";
import {
  isClosed,
  itemsLayout,
  OWNER,
  type Layout,
  type Row,
  stateKind,
} from "../commands/plans/table.ts";
import { preference } from "../core/assets.ts";
import { defaultStatePrefixes, fold, type StatePrefixes } from "../plan-catalog/states.ts";
import { answerOwner, outputFor, planOrder, type Entry, type OwnerOutput } from "./owner-result.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

type Host = {
  assets: Parameters<typeof preference>[0];
  plansDir: string;
  journal: Parameters<typeof watchPlansDir>[0];
};
type Options = { repo: string | undefined; batch: number | undefined; folded: StatePrefixes };

function optionsOf({ assets }: Host): Options {
  const configured = preference(assets, "board.state_prefixes");
  const prefixes = configured === undefined ? defaultStatePrefixes : validPrefixes(configured);
  if (prefixes === undefined) deferNow("state prefixes need Python");
  const fallback = preference(assets, "board.default_repo");
  const repo = typeof fallback === "string" ? forgeRepo(fallback) : undefined;
  const batch = preference(assets, "board.forge_batch_size");
  return { repo, batch: batch === undefined ? 100 : undefined, folded: fold(prefixes) };
}

// A non-forge key is the entire stripped Ref, with no secondary keys.
// Only pipes and backslashes can be escaped in a cell.
function mayContain(text: string, literal: string): boolean {
  return literal.includes("|") || literal.includes("\\") || text.includes(literal);
}

function asksOwner(row: Row, options: Options): boolean {
  return (
    OWNER.exec(row.owner)?.[2] !== undefined ||
    stateKind(row.state, options.folded) === "needs-owner"
  );
}

function uniqueRows(layout: Layout): Row[] {
  const counts = new Map<string, number>();
  for (const row of layout.rows) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  return layout.rows.filter((row) => row.wide && counts.get(row.id) === 1);
}

function entries(
  { text, path }: { text: string; path: string },
  options: Options,
  literal: string | undefined,
): Entry[] {
  if (literal !== undefined && !mayContain(text, literal)) return [];
  const plan = scanPlanText(text, literal !== undefined);
  const layout = itemsLayout(plan, true);
  if (!layout) return [];
  if (literal !== undefined) requireDecisionText(layout.head.join("|"));
  const repo = literal === undefined ? planRepo(plan, options.repo) : undefined;
  const extra = extraColumns(layout);
  const closed = isClosed(plan);
  const result: Entry[] = [];
  for (const row of uniqueRows(layout)) {
    const ref = cellOf(row, layout.columns, "ref");
    if (literal !== undefined) {
      if (ref !== literal) continue;
      requireDecisionText(row.owner + "|" + row.state);
    }
    const asks = !closed && asksOwner(row, options);
    const decisions = cellOf(row, extra, "decisions");
    const history = decisions !== "" && decisions !== "[]";
    if (!asks && !history) continue;
    const keys = decisionKeys(ref, repo, options.batch);
    result.push({
      path,
      keys,
      asks,
      id: row.id,
      decisions,
      decision: OWNER.exec(row.owner)?.[2] ?? null,
      asked: cellOf(row, extra, "asked_at"),
      rejected: cellOf(row, extra, "rejected_decisions"),
    });
  }
  return result;
}

const overlaps = (a: Set<string>, b: Set<string>): boolean => [...a].some((key) => b.has(key));

function watchedPlans(host: Host, ref: string, selected: Plan | undefined) {
  const watch = watchPlansDir(host.journal, host.plansDir);
  // _board_paths sorts stems, then _decision_rows takes the first name per real file.
  const plans = new Map<string, { path: string; text: string }>();
  for (const file of [...watch.plans].sort((a, b) => planOrder(a.name, b.name)))
    if (!plans.has(file.real)) plans.set(file.real, { path: file.path, text: file.text });
  if (selected !== undefined) {
    const snapshot = plans.get(selected.path);
    if (snapshot === undefined) deferNow("plan outside the scanned folder");
    if (snapshot.text !== selected.base.bytes.toString("utf8")) deferNow("plan changed");
  }
  const relevant = new Set<string>();
  watch.checks.push(({ real, text, path }) => {
    if (real === selected?.path) deferNow("plan changed");
    const lower = text.toLowerCase();
    if (!lower.includes("needs owner") && !lower.includes("decisions")) return;
    const options = optionsOf(host);
    if (selected) {
      const row = itemsLayout(selected, true)?.rows.find((item) => item.id === ref);
      if (!row || asksOwner(row, options)) deferNow("owner decision changed");
      return;
    }
    const wanted = decisionKeys(ref, options.repo, options.batch);
    const [first] = wanted;
    const literal = first?.startsWith("text:") === true ? first.slice(5) : undefined;
    for (const row of entries({ text, path }, options, literal))
      if (overlaps(row.keys, wanted) || overlaps(row.keys, relevant))
        deferNow("owner decision changed");
  });
  return { plans, relevant };
}

function explicitAnswer(
  selected: Plan,
  ref: string,
  options: Options,
  plans: ReturnType<typeof watchedPlans>["plans"],
  output: OwnerOutput | undefined,
  verify: () => boolean,
): void {
  const row = itemsLayout(selected, true)?.rows.find((item) => item.id === ref);
  if (!row) deferNow("open plan and stable item ID required");
  if (!asksOwner(row, options)) return;
  const own = entries(
    { path: selected.path, text: selected.base.bytes.toString("utf8") },
    options,
    undefined,
  );
  const target = own.find((item) => item.id === ref);
  if (!target || !output) deferNow("open plan and stable item ID required");
  if (target.keys.size)
    for (const [real, file] of Array.from(plans))
      if (real !== selected.path) own.push(...entries(file, options, undefined));
  return answerOwner(output, target, own, verify);
}

export function requireNoOwnerDecision(
  host: Host,
  env: RoutingEnv,
  ref: string,
  selected?: Plan,
): void {
  const output = outputFor(env);
  if (output) output.note = "";
  const { plans, relevant } = watchedPlans(host, ref, selected);
  // No answer or earlier note exists without a Decisions column somewhere,
  // including in closed plans. Thread ownership never filters these rows.
  const files = [...plans.values()].filter(({ text }) =>
    text.toLowerCase().includes("needs owner"),
  );
  if (
    !files.length ||
    (selected && !files.some(({ text }) => text.toLowerCase().includes("decisions")))
  )
    return;
  const options = optionsOf(host);
  const verify = () => host.journal.verify();
  if (selected !== undefined) return explicitAnswer(selected, ref, options, plans, output, verify);
  let rows: Entry[];
  let wanted: Set<string>;
  try {
    wanted = decisionKeys(ref, options.repo, options.batch);
    if (wanted.size === 0) return;
    const [first] = wanted;
    const literal = first?.startsWith("text:") === true ? first.slice(5) : undefined;
    rows = files.flatMap((file) => entries(file, options, literal));
  } catch {
    return deferNow("a plan that names this ref needs Python");
  }
  const candidates = rows.filter((row) => row.asks && overlaps(row.keys, wanted));
  for (const candidate of candidates) for (const key of candidate.keys) relevant.add(key);
  const [target] = candidates;
  if (candidates.length !== 1 || target === undefined) return;
  if (!output) deferNow("owner decision changed");
  answerOwner(output, target, rows, verify);
}
