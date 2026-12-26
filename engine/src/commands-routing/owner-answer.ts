// _selection_owner_answer runs before the review cap. Even an older decision
// can add a note, so leave any matching history to Python.
import { planTexts } from "../commands-dispatch/pause-check.ts";
import { cellOf, extraColumns } from "../commands/plans/item-meta.ts";
import { decisionKeys, forgeRepo, planRepo } from "../commands/plans/plan-fields.ts";
import { scanPlanText, type Plan } from "../commands/plans/plan-file.ts";
import { validPrefixes } from "../commands/plans/state-prefixes.ts";
import { isClosed, itemsLayout, OWNER, stateKind } from "../commands/plans/table.ts";
import { preference } from "../core/assets.ts";
import { defaultStatePrefixes, fold, type StatePrefixes } from "../plan-catalog/states.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

type Host = Pick<SelectHost, "assets" | "plansDir" | "journal">;
type Options = { repo: string | undefined; batch: number | undefined; folded: StatePrefixes };
type Entry = { keys: Set<string>; asks: boolean; history: boolean };

function optionsOf({ assets }: Host): Options {
  const configured = preference(assets, "board.state_prefixes");
  const prefixes = configured === undefined ? defaultStatePrefixes : validPrefixes(configured);
  if (prefixes === undefined) deferNow("state prefixes need Python");
  const fallback = preference(assets, "board.default_repo");
  const repo = typeof fallback === "string" ? forgeRepo(fallback) : undefined;
  const batch = preference(assets, "board.forge_batch_size");
  return { repo, batch: batch === undefined ? 100 : undefined, folded: fold(prefixes) };
}

function entries(text: string, options: Options): Entry[] {
  const plan = scanPlanText(text);
  const layout = itemsLayout(plan);
  if (!layout) return [];
  const repo = planRepo(plan, options.repo);
  const extra = extraColumns(layout);
  const closed = isClosed(plan);
  const ids = new Map<string, number>();
  for (const row of layout.rows) ids.set(row.id, (ids.get(row.id) ?? 0) + 1);
  const result: Entry[] = [];
  for (const row of layout.rows) {
    if (!row.wide || (layout.columns.has("id") && ids.get(row.id) !== 1)) continue;
    const asks =
      !closed &&
      (OWNER.exec(row.owner)?.[2] !== undefined ||
        stateKind(row.state, options.folded) === "needs-owner");
    const decisions = cellOf(row, extra, "decisions");
    const history = decisions !== "" && decisions !== "[]";
    if (!asks && !history) continue;
    const keys = decisionKeys(cellOf(row, layout.columns, "ref"), repo, options.batch);
    if (keys.size === 0) continue;
    // Without explicit IDs Python may assign the same legacy key twice.
    if (!layout.columns.has("id")) deferNow("a plan that names this ref needs Python");
    result.push({ keys, asks, history });
  }
  return result;
}

const overlaps = (a: Set<string>, b: Set<string>): boolean => [...a].some((key) => b.has(key));

export function requireNoOwnerDecision(host: Host, ref: string, selected?: Plan): void {
  const plans = new Map(
    planTexts(host.plansDir, host.journal).map(({ real, text }) => [real, text]),
  );
  if (selected !== undefined) {
    const snapshot = plans.get(selected.path);
    if (snapshot === undefined) deferNow("plan outside the scanned folder");
    if (snapshot !== selected.base.bytes.toString("utf8")) deferNow("plan changed");
  }
  // No answer or earlier note exists without a Decisions column somewhere,
  // including in closed plans. Thread ownership never filters these rows.
  const texts = [...plans.values()].filter((text) => text.toLowerCase().includes("needs owner"));
  if (!texts.some((text) => text.toLowerCase().includes("decisions"))) return;
  // Explicit plans select a stable ID, even when its own Ref cell is empty.
  const options = optionsOf(host);
  if (selected !== undefined) {
    const row = itemsLayout(selected)?.rows.find((item) => item.id === ref);
    if (
      row === undefined ||
      OWNER.exec(row.owner)?.[2] !== undefined ||
      stateKind(row.state, options.folded) === "needs-owner"
    )
      deferNow("an owner decision may be open for this ref");
    return;
  }
  let rows: Entry[];
  let wanted: Set<string>;
  try {
    wanted = decisionKeys(ref, options.repo, options.batch);
    if (wanted.size === 0) return;
    rows = texts.flatMap((text) => entries(text, options));
  } catch {
    return deferNow("a plan that names this ref needs Python");
  }
  const candidates = rows.filter((row) => row.asks && overlaps(row.keys, wanted));
  const [target] = candidates;
  if (candidates.length !== 1 || target === undefined) return;
  // _decision_matches uses every key of the target, including keys absent
  // from the command line. A closed or differently owned peer can answer.
  if (rows.some((row) => row.history && overlaps(row.keys, target.keys)))
    deferNow("an owner decision may be open for this ref");
}
