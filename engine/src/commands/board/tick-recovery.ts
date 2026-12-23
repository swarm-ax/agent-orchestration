// The recovery blocks of an all-plans tick: `_conversation_steps` and `_print_conversation_groups`
// in skills/agent-orchestration/scripts/orch_tick.py, without `--full` and `--mine` (both defer).
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { claimKey, type Observation, type SelectedBlock } from "../../supervision/entry.ts";
import {
  CAP,
  PLAN_LINE_MAX,
  filled,
  more,
  shellQuote,
  shown,
  width,
} from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { isMap, own, readPages } from "./listing.ts";

const unprintable = pythonRegex(String.raw`[^\x20-\x7e]`);
const CONTINUE = '"Continue the assigned work and report the outcome."';

/** Date, time with seconds and a zone in whole minutes, year 1 on: what both languages read alike. */
const plainStamp = pythonRegex(
  String.raw`^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}[T ](?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\Z`,
);

/** Snapshot rows whose harness or timestamps Python may read differently defer, before the lock. */
export function requirePlainRows(rows: readonly unknown[]): void {
  for (const row of rows) {
    if (!isMap(row)) continue;
    const { harness, last_activity_at, reset_at } = row;
    if (typeof (harness ?? "") !== "string") deferNow("thread harness needs Python");
    for (const stamp of [last_activity_at, reset_at])
      if (typeof stamp === "string" && !plainStamp.test(stamp))
        deferNow("timestamp form needs Python");
  }
}

/** The same for T3 listings, whose repeated rows are ranked by time before the tick sees them. */
export function requirePlainPages(files: readonly string[]): void {
  const pages = readPages(files);
  if ("fault" in pages) return deferNow("listing changed while it was read");
  const rows = pages.flatMap((page) => page.rows).filter(isMap);
  requirePlainRows(rows.map((row) => ({ last_activity_at: own(row, "updatedAt") })));
}

/** What the blocks do not port: Codex resumes, the owner's own thread and text beyond ASCII. */
export function requireRecoverable(alerts: readonly Observation[], pdir: string): void {
  for (const alert of alerts) {
    if (alert.harness === "codex") deferNow("Codex recovery steps need Python");
    if (alert.classification === "self-assigned") deferNow("the owner's own thread needs Python");
    const texts = [pdir, alert.plan, alert.item, alert.thread ?? "", alert.owning_thread ?? ""];
    texts.push(alert.harness ?? "", alert.last_activity_at ?? "");
    if (texts.some((text) => unprintable.test(text))) deferNow("recovery text needs Python");
  }
}

/** `_conversation_command`: break a long command between shell arguments. */
function command(label: string, words: readonly string[]): string[] {
  const quoted = words.map(shellQuote);
  const limit = PLAN_LINE_MAX - 4;
  const full = label + quoted.join(" ");
  if (width(full) <= limit) return [full];
  const lines: string[] = [];
  let line = label.trimEnd();
  for (const word of quoted) {
    if (width(line) + width(word) + 3 > limit) {
      lines.push(line + " \\");
      line = "  " + word;
    } else line += " " + word;
  }
  return [...lines, line];
}

/** The steps of one quota or failed block: record the limit, reselect, then hand off and record. */
function reselect(pdir: string, assignments: readonly Observation[], alert: Observation): string[] {
  const reset = alert.reset_at === undefined ? "" : ` (reset ${alert.reset_at})`;
  const quota = alert.classification === "quota";
  const exhaust = ["orch.py", "exhaust", "<provider>", "<error>"];
  const select = ["orch.py", "select", "--role", "<role>", "--complexity", "<complexity>"];
  select.push("--risk", "<risk>", "--available", "<available>", "--ref", alert.item);
  const steps = [
    quota
      ? `confirm the worker is still stopped on quota${reset}. Re-select with the command below`
      : "confirm the worker is still stopped. If the failure reports quota, record the limit and prefer an in-place switch",
    "If the quota stop is unrecorded, fill <provider> with the provider instance and <error> with the run error.",
    "Run exhaust before selecting, or omit the exhausted pairs from <available>.",
    ...command("Exhaust: ", exhaust),
    ...command("Select: ", select),
    "Fill <role>, <complexity>, and <risk> from the dispatch. Fill <available> with discovery's comma-separated " +
      "provider:model pairs or @file. Carry over dispatch-specific flags and follow select's action.",
    quota
      ? `If select permits a switch in place, switch the worker to the selected model and send ${CONTINUE}`
      : `If the failure reports quota and select permits a switch in place, switch the worker and send ${CONTINUE}`,
    "If select permits a launch and a new thread is needed, relaunch the assignment using the handoff below.",
    "After relaunch, fill <worker-id> from Worker ID and <new-id> and <harness> from the replacement.",
  ];
  for (const assignment of assignments.slice(0, CAP)) {
    const target = join(pdir, assignment.plan + ".md");
    const handoff = ["orch.py", "item", "handoff", target, "--only", assignment.item];
    const record = ["orch.py", "item", target, assignment.item, "--replace-thread=<worker-id>"];
    record.push("--thread=<new-id>", "--thread-harness=<harness>");
    steps.push(...command("Handoff: ", handoff), ...command("Record: ", record));
  }
  if (assignments.length > CAP)
    steps.push(
      more(assignments.length - CAP),
      "Find remaining assignments in data.plans from board --json (16 KB per page by default) and repeat their handoff and replacement.",
      "Use --repo OWNER/REPO to scope the search and --exceptions for exception-only scans.",
      "Keep the same filters and pass --cursor <next_cursor> until next_cursor is null or absent. Restart without --cursor if it is stale.",
    );
  return steps;
}

function recovery(pdir: string, assignments: readonly Observation[], alert: Observation): string[] {
  const kind = alert.classification;
  const item = ["orch.py", "item", join(pdir, alert.plan + ".md"), alert.item];
  if (kind === "no-thread") {
    const words = [...item, "--thread=<id>", "--thread-harness=<harness>"];
    return ["fill <id> and <harness> from the dispatch", ...command("Run: ", words)];
  }
  if (kind === "cancelled") {
    const decision = "whether to keep the worker stopped or authorize a replacement";
    return [
      filled(alert.owning_thread)
        ? `decide ${decision}`
        : `ask the owning orchestrator ${decision}`,
    ];
  }
  if (kind === "finished-unreported" || kind === "not open") {
    const step =
      kind === "not open"
        ? "confirm the outcome and update the item"
        : "collect the worker's result and fill <state> with the resulting plan state";
    return [step, ...command("Run: ", [...item, "--state", "<state>"])];
  }
  if (kind !== "quota" && kind !== "failed") return [`resume the worker with ${CONTINUE}`];
  return reselect(pdir, assignments, alert);
}

function block(pdir: string, assignments: readonly Observation[]): string[] {
  const alert = assignments[0];
  if (alert === undefined) return [];
  let location = `${shown(alert.plan, 60)}/${alert.item}`;
  if (assignments.length > 1) location += ` (+${assignments.length - 1} assignments)`;
  const evidence =
    alert.classification === "stalled"
      ? ` (last activity ${alert.last_activity_at}; limit ${alert.stall_minutes} min)`
      : "";
  const [first, ...steps] = recovery(pdir, assignments, alert);
  const head =
    alert.classification === "not open"
      ? `  ${location} | not open: ${first}`
      : `  ${alert.classification}${evidence} for ${location}: ${first}`;
  const ids: string[] = [];
  for (const { thread } of assignments)
    if (filled(thread) && !ids.includes(thread)) ids.push(thread);
  const workers = ids.slice(0, CAP).map((id) => "Worker ID: " + id);
  if (ids.length > CAP) workers.push(more(ids.length - CAP));
  return [head, ...[...workers, ...steps].map((line) => "    " + line)];
}

/** `_print_conversation_groups`: the claimed blocks by owner, and what stays unclaimed. */
export function recoveryLines(
  pdir: string,
  selected: readonly SelectedBlock[],
  alerts: readonly Observation[],
  claimed: Readonly<Record<string, string>>,
  day: string,
): string[] {
  const pending = new Map<string | null, Set<string>>();
  for (const alert of alerts) {
    const key = claimKey(alert);
    if (Object.hasOwn(claimed, key) && claimed[key] === day) continue;
    const keys = pending.get(alert.owning_thread) ?? new Set<string>();
    pending.set(alert.owning_thread, keys.add(key));
  }
  const owners: (string | null)[] = [];
  for (const { owner } of selected) if (!owners.includes(owner)) owners.push(owner);
  const lines: string[] = [];
  for (const owner of owners) {
    const blocks = selected.filter((entry) => entry.owner === owner);
    lines.push(`orchestrator: ${filled(owner) ? owner : "unassigned"}`);
    for (const { assignments } of blocks) lines.push(...block(pdir, assignments));
    const overflow = (pending.get(owner)?.size ?? 0) - blocks.length;
    if (overflow > 0) lines.push("  " + more(overflow));
    lines.push(
      filled(owner)
        ? `  action: send these steps to ${shellQuote(owner)}`
        : "  action: add Owner thread: <id> to each listed plan with its orchestrator's ID and rerun tick",
    );
  }
  if (pending.size > owners.length) lines.push(more(pending.size - owners.length));
  return lines;
}
