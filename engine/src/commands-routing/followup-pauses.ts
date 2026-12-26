// Subset of `partition_paused_work` (orch_pause.py) for due follow-ups: returns the due entries
// held by a paused plan, and defers narrowly on thread snapshots, unreadable/legacy plans or
// non-plain entry fields.
import { realpathSync } from "node:fs";

import { planTexts } from "../commands-dispatch/pause-check.ts";
import { pyStrip } from "../commands-plans/types.ts";
import { scanPlan } from "../commands/plans/plan-file.ts";
import { itemsLayout, unescape, type Layout } from "../commands/plans/table.ts";
import { isAscii } from "../commands/review/report-text.ts";
import type { YamlMap } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  labels,
  ownerThreadOf,
  pauseRepoOf,
  pauseView,
  refKey,
  sameRef,
} from "../plan-catalog/pauses.ts";
import { deferNow } from "./types.ts";

type Journal = NonNullable<Parameters<typeof planTexts>[1]>;
const MARKER = "<!-- orch:paused ";
const THREADS_COL = pythonRegex(String.raw`^threads?\Z`);
const PRINTABLE_THREAD = pythonRegex(String.raw`^[\x21-\x2b\x2d-\x7b\x7d-\x7e]+\Z`);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type PausedRow = { id: string; labels: ReadonlySet<string>; threads: readonly string[] };
type PausedPlan = {
  slug: string;
  wholePlan: boolean;
  repo: string | undefined;
  ownerThread: string | undefined;
  rows: readonly PausedRow[];
  itemKeys: ReadonlySet<string>;
  refKeys: readonly string[];
};

function layoutRows(layout: Layout | undefined, repo: string | undefined): PausedRow[] {
  if (layout === undefined) return [];
  if (!layout.columns.has("id")) deferNow("a paused plan has legacy item rows");
  const used = new Set(layout.columns.values());
  const threadsIdx = layout.head.findIndex(
    (cell, index) => !used.has(index) && THREADS_COL.test(cell.toLowerCase()),
  );
  const refIdx = layout.columns.get("ref") ?? -1;
  return layout.rows.map((row) => {
    const rawRef = refIdx >= 0 ? unescape(row.cells[refIdx] ?? "") : "";
    const rawThreads = threadsIdx >= 0 ? unescape(row.cells[threadsIdx] ?? "") : "";
    const threads = rawThreads === "" ? [] : rawThreads.split(",").map((part) => pyStrip(part));
    return { id: row.id, labels: labels(row.id, rawRef, repo), threads };
  });
}

function loadPausedPlans(plansDir: string, journal: Journal): PausedPlan[] {
  const paused: PausedPlan[] = [];
  for (const { name, path, text } of planTexts(plansDir, journal)) {
    if (!text.includes(MARKER)) continue;
    let view: ReturnType<typeof pauseView>;
    try {
      view = pauseView(text);
    } catch {
      deferNow("invalid pause record");
    }
    if (view.keys.length === 0) continue;
    if (journal.readFile(`${path.slice(0, -".md".length)}.threads.json`).kind !== "absent")
      deferNow("a paused plan has a thread snapshot");
    let layout: Layout | undefined;
    try {
      const plan = scanPlan(realpathSync.native(path));
      if (utf8.decode(plan.base.bytes) !== text) deferNow("a paused plan changed during read");
      layout = itemsLayout(plan);
    } catch {
      deferNow("a paused plan needs Python");
    }
    const repo = pauseRepoOf(view.plain, view.span);
    const wholePlan = view.keys.includes("plan");
    const ownerThread =
      wholePlan && view.span !== undefined ? ownerThreadOf(view.plain, view.span) : undefined;
    paused.push({
      slug: name.slice(0, -".md".length),
      wholePlan,
      repo,
      ownerThread,
      rows: layoutRows(layout, repo),
      itemKeys: new Set(view.keys.filter((k) => k.startsWith("item ")).map((k) => k.slice(5))),
      refKeys: view.keys.filter((k) => k.startsWith("ref ")).map((k) => refKey(k.slice(4), repo)),
    });
  }
  return paused;
}

function rowMatches(row: PausedRow, rk: string, thread: string): boolean {
  if (thread !== "" && row.threads.includes(thread)) return true;
  if (rk === "") return false;
  for (const label of row.labels) if (sameRef(rk, label)) return true;
  return false;
}

function planHolds(plan: PausedPlan, ref: string, thread: string): boolean {
  const rk = ref === "" ? "" : refKey(ref, plan.repo);
  if (plan.wholePlan) {
    if (ref === plan.slug) return true;
    if (thread !== "" && plan.ownerThread === thread && PRINTABLE_THREAD.test(thread)) return true;
    return plan.rows.some((row) => rowMatches(row, rk, thread));
  }
  const matched = plan.rows.filter((row) => rowMatches(row, rk, thread));
  if (matched.some((row) => plan.itemKeys.has(row.id))) return true;
  const rowLabels = new Set<string>();
  for (const row of matched) for (const label of row.labels) rowLabels.add(label);
  return plan.refKeys.some((cand) => rowLabels.has(cand) || sameRef(rk, cand));
}

export function pausedFollowups(
  plansDir: string,
  entries: readonly YamlMap[],
  journal: Journal,
): Set<YamlMap> {
  const held = new Set<YamlMap>();
  if (entries.length === 0) return held;
  const paused = loadPausedPlans(plansDir, journal);
  if (paused.length === 0) return held;
  for (const entry of entries) {
    const rawRef = entry.get("ref");
    const rawThread = entry.get("thread");
    if (rawRef !== undefined && rawRef !== null && typeof rawRef !== "string")
      deferNow("a follow-up ref needs Python");
    if (rawThread !== undefined && rawThread !== null && typeof rawThread !== "string")
      deferNow("a follow-up thread needs Python");
    const ref = typeof rawRef === "string" ? rawRef : "";
    const thread = typeof rawThread === "string" ? rawThread : "";
    if (thread !== "" && !isAscii(thread)) deferNow("a follow-up thread needs Python");
    if (paused.some((plan) => planHolds(plan, ref, thread))) held.add(entry);
  }
  return held;
}
