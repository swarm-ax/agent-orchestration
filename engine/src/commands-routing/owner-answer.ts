// _selection_owner_answer runs before the review cap. Even an older decision
// can add a note, so leave any matching history to Python.
import {
  planTexts,
  plansWatchOf,
  watchPlanTexts,
  type PlanChange,
} from "../commands-dispatch/pause-check.ts";
import { cellOf, extraColumns } from "../commands/plans/item-meta.ts";
import { decisionKeys, forgeRepo, planRepo } from "../commands/plans/plan-fields.ts";
import { requireDecisionText, scanPlanText, type Plan } from "../commands/plans/plan-file.ts";
import { validPrefixes } from "../commands/plans/state-prefixes.ts";
import { isClosed, itemsLayout, OWNER, type Row, stateKind } from "../commands/plans/table.ts";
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

function entries(text: string, options: Options, literal: string | undefined): Entry[] {
  if (literal !== undefined && !mayContain(text, literal)) return [];
  const plan = scanPlanText(text, literal !== undefined);
  const layout = itemsLayout(plan);
  if (!layout) return [];
  if (literal !== undefined) requireDecisionText(layout.head.join("|"));
  const repo = literal === undefined ? planRepo(plan, options.repo) : undefined;
  const extra = extraColumns(layout);
  const closed = isClosed(plan);
  const ids = new Map<string, number>();
  for (const row of layout.rows) ids.set(row.id, (ids.get(row.id) ?? 0) + 1);
  const result: Entry[] = [];
  for (const row of layout.rows) {
    if (!row.wide || (layout.columns.has("id") && ids.get(row.id) !== 1)) continue;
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
    if (keys.size === 0) continue;
    // Without explicit IDs Python may assign the same legacy key twice.
    if (!layout.columns.has("id")) deferNow("a plan that names this ref needs Python");
    result.push({ keys, asks, history });
  }
  return result;
}

const overlaps = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  [...a].some((key) => b.has(key));

type OwnerWatch = {
  host: Host;
  ref: string;
  selected?: Plan | undefined;
  deferredNeedsOwner?: boolean;
  candidateFiles?: ReadonlySet<string>;
  existingAskKeys?: ReadonlySet<string>;
  options?: Options;
  wanted?: Set<string>;
  literal?: string | undefined;
};

function selectedSafe(change: PlanChange, selected: Plan, w: OwnerWatch): boolean {
  if (change.kind === "threads") return true;
  if (change.real === selected.path || change.path === selected.path) return false;
  if (change.kind === "delete" || !change.text.toLowerCase().includes("decisions")) return true;
  const row = itemsLayout(selected)?.rows.find((item) => item.id === w.ref);
  return row !== undefined && !asksOwner(row, w.options ?? optionsOf(w.host));
}

function ownerChangeSafe(change: PlanChange, w: OwnerWatch): boolean {
  if (w.selected !== undefined) return selectedSafe(change, w.selected, w);
  if (change.kind === "threads") return true;
  if (change.kind === "delete") return !(w.candidateFiles?.has(change.real) === true);
  if (w.candidateFiles?.has(change.real) === true) return false;
  const lower = change.text.toLowerCase();
  if (!lower.includes("needs owner") && !lower.includes("decisions")) return true;
  if (w.deferredNeedsOwner === true && lower.includes("decisions")) return false;
  const options = w.options ?? optionsOf(w.host);
  const wanted = w.wanted ?? decisionKeys(w.ref, options.repo, options.batch);
  if (wanted.size === 0) return true;
  const [first] = wanted;
  const literal =
    w.wanted !== undefined
      ? w.literal
      : first?.startsWith("text:") === true
        ? first.slice(5)
        : undefined;
  const fileEntries = entries(change.text, options, literal);
  const askKeys = w.existingAskKeys;
  return (
    !fileEntries.some((row) => row.asks && overlaps(row.keys, wanted)) &&
    !(
      askKeys !== undefined &&
      askKeys.size > 0 &&
      fileEntries.some((row) => row.history && overlaps(row.keys, askKeys))
    )
  );
}

function collectOwner(
  plans: ReadonlyMap<string, string>,
  options: Options,
  wanted: Set<string>,
  literal: string | undefined,
) {
  const [rows, candidateFiles, existingAskKeys] = [
    [] as Entry[],
    new Set<string>(),
    new Set<string>(),
  ];
  for (const [real, text] of Array.from(plans)) {
    if (!text.toLowerCase().includes("needs owner")) continue;
    for (const item of entries(text, options, literal)) {
      rows.push(item);
      if (item.asks && overlaps(item.keys, wanted)) {
        candidateFiles.add(real);
        for (const key of item.keys) existingAskKeys.add(key);
      }
    }
  }
  return { rows, candidateFiles, existingAskKeys };
}

function checkUnselected(
  plans: ReadonlyMap<string, string>,
  host: Host,
  ref: string,
  options: Options,
  watch: ReturnType<typeof plansWatchOf>,
): void {
  let wanted: Set<string>;
  let literal: string | undefined;
  let collected: ReturnType<typeof collectOwner>;
  try {
    wanted = decisionKeys(ref, options.repo, options.batch);
    if (wanted.size === 0) {
      watch?.predicates.push((c) => ownerChangeSafe(c, { host, ref, options, wanted }));
      return;
    }
    const [first] = wanted;
    literal = first?.startsWith("text:") === true ? first.slice(5) : undefined;
    collected = collectOwner(plans, options, wanted, literal);
  } catch {
    return deferNow("a plan that names this ref needs Python");
  }
  const candidates = collected.rows.filter((row) => row.asks && overlaps(row.keys, wanted));
  const [target] = candidates;
  if (
    candidates.length === 1 &&
    target !== undefined &&
    collected.rows.some((row) => row.history && overlaps(row.keys, target.keys))
  )
    deferNow("an owner decision may be open for this ref");
  watch?.predicates.push((c) =>
    ownerChangeSafe(c, { host, ref, ...collected, options, wanted, literal }),
  );
}

export function requireNoOwnerDecision(host: Host, ref: string, selected?: Plan): void {
  const watch = plansWatchOf(host.journal, host.plansDir);
  const scanned =
    watch === undefined ? planTexts(host.plansDir, host.journal) : watchPlanTexts(watch);
  const plans = new Map(scanned.map(({ real, text }) => [real, text]));
  if (selected !== undefined) {
    const snapshot = plans.get(selected.path);
    if (snapshot === undefined) deferNow("plan outside the scanned folder");
    if (snapshot !== selected.base.bytes.toString("utf8")) deferNow("plan changed");
  }
  const texts = [...plans.values()].filter((text) => text.toLowerCase().includes("needs owner"));
  if (!texts.some((text) => text.toLowerCase().includes("decisions"))) {
    watch?.predicates.push((c) =>
      ownerChangeSafe(c, { host, ref, selected, deferredNeedsOwner: texts.length > 0 }),
    );
    return;
  }
  const options = optionsOf(host);
  if (selected !== undefined) {
    const row = itemsLayout(selected)?.rows.find((item) => item.id === ref);
    if (row === undefined || asksOwner(row, options))
      deferNow("an owner decision may be open for this ref");
    watch?.predicates.push((c) => ownerChangeSafe(c, { host, ref, selected, options }));
    return;
  }
  checkUnselected(plans, host, ref, options, watch);
}
