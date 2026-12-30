// _selection_owner_answer runs before the review cap. Even an older decision
// can add a note, so leave any matching history to Python.
import { createHash } from "node:crypto";

import { watchPlansDir } from "../commands-dispatch/host-watch.ts";
import { cellOf, extraColumns, ITEM_ID } from "../commands/plans/item-meta.ts";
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
  unescape,
} from "../commands/plans/table.ts";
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

// Python assigns IDs to every legacy row, including narrow rows, before counting duplicates.
function legacyIds(layout: Layout): Map<Row, string> {
  const fields = layout.rows.map((row) => {
    const label = cellOf(row, layout.columns, "item") || unescape(row.cells[0] ?? "");
    const what = cellOf(row, layout.columns, "what");
    return { row, key: what ? label : "", title: what || label };
  });
  const reserved = new Set(fields.map(({ key }) => key).filter((key) => ITEM_ID.test(key)));
  const used = new Set(reserved);
  const ids = new Map<Row, string>();
  for (const { row, key, title } of fields) {
    const base = `i-${createHash("sha256").update(title).digest("hex").slice(0, 8)}`;
    let id = reserved.has(key) ? key : base;
    if (!reserved.has(key)) for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    ids.set(row, id);
    used.add(id);
  }
  return ids;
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
  const legacy = layout.columns.has("id") ? undefined : legacyIds(layout);
  const ids = new Map<string, number>();
  for (const row of layout.rows) {
    const id = legacy?.get(row) ?? row.id;
    ids.set(id, (ids.get(id) ?? 0) + 1);
  }
  const result: Entry[] = [];
  for (const row of layout.rows) {
    if (!row.wide || ids.get(legacy?.get(row) ?? row.id) !== 1) continue;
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
    result.push({ keys, asks, history });
  }
  return result;
}

const overlaps = (a: Set<string>, b: Set<string>): boolean => [...a].some((key) => b.has(key));

export function requireNoOwnerDecision(host: Host, ref: string, selected?: Plan): void {
  const watch = watchPlansDir(host.journal, host.plansDir);
  const plans = new Map(watch.plans.map(({ real, text }) => [real, text]));
  if (selected !== undefined) {
    const snapshot = plans.get(selected.path);
    if (snapshot === undefined) deferNow("plan outside the scanned folder");
    if (snapshot !== selected.base.bytes.toString("utf8")) deferNow("plan changed");
  }
  const relevant = new Set<string>();
  watch.checks.push(({ real, text }) => {
    if (real === selected?.path) deferNow("plan changed");
    const lower = text.toLowerCase();
    if (!lower.includes("needs owner") && !lower.includes("decisions")) return;
    const options = optionsOf(host);
    if (selected) {
      const row = itemsLayout(selected)?.rows.find((item) => item.id === ref);
      if (!row || asksOwner(row, options)) deferNow("owner decision changed");
      return;
    }
    const wanted = decisionKeys(ref, options.repo, options.batch);
    const [first] = wanted;
    const literal = first?.startsWith("text:") === true ? first.slice(5) : undefined;
    for (const row of entries(text, options, literal))
      if (overlaps(row.keys, wanted) || overlaps(row.keys, relevant))
        deferNow("owner decision changed");
  });
  // No answer or earlier note exists without a Decisions column somewhere,
  // including in closed plans. Thread ownership never filters these rows.
  const texts = [...plans.values()].filter((text) => text.toLowerCase().includes("needs owner"));
  const history = texts.some((text) => text.toLowerCase().includes("decisions"));
  if (!texts.length || (selected && !history)) return;
  // Explicit plans select a stable ID, even when its own Ref cell is empty.
  const options = optionsOf(host);
  if (selected !== undefined) {
    const row = itemsLayout(selected)?.rows.find((item) => item.id === ref);
    if (row === undefined || asksOwner(row, options))
      deferNow("an owner decision may be open for this ref");
    return;
  }
  let rows: Entry[];
  let wanted: Set<string>;
  try {
    wanted = decisionKeys(ref, options.repo, options.batch);
    if (wanted.size === 0) return;
    const [first] = wanted;
    const literal = first?.startsWith("text:") === true ? first.slice(5) : undefined;
    rows = texts.flatMap((text) => entries(text, options, literal));
  } catch {
    return deferNow("a plan that names this ref needs Python");
  }
  const candidates = rows.filter((row) => row.asks && overlaps(row.keys, wanted));
  for (const candidate of candidates) for (const key of candidate.keys) relevant.add(key);
  const [target] = candidates;
  if (candidates.length !== 1 || target === undefined) return;
  // _decision_matches uses every key of the target, including keys absent
  // from the command line. A closed or differently owned peer can answer.
  if (rows.some((row) => row.history && overlaps(row.keys, target.keys)))
    deferNow("an owner decision may be open for this ref");
}
