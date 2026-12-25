// The row fields an `item` change sets from its flags (`_item_changes`), with the owner question
// `--needs-owner` asks and the stamp `_record_question_revision` writes beside it.
import { pyStrip } from "../../commands-plans/types.ts";
import type { Flags } from "../shared/argv.ts";
import { deferNow } from "../shared/result.ts";
import { cellOf, pyPrintable } from "./item-meta.ts";
import { badThreads, threadsCell, type ThreadFlags } from "./item-threads.ts";
import type { Row } from "./table.ts";

const ASKED = "yes: ";

/**
 * The row fields the flags set, before the oracle's whitespace strip. `--needs-owner` also stamps
 * the question's `asked_at` with `local` (`now.isoformat(timespec="microseconds")`) and clears its
 * rejected decisions; `reviseQuestion` drops both where Python keeps the row's stamp.
 */
export function changesOf(
  flags: Flags,
  ids: readonly string[] | undefined,
  local: string,
): Map<string, string> {
  const changes = new Map<string, string>();
  for (const k of ["state", "note", "ref", "after"] as const)
    if (typeof flags.get(`--${k}`) === "string") changes.set(k, String(flags.get(`--${k}`)));
  if (ids !== undefined) changes.set("threads", threadsCell(ids));
  const question = flags.get("--needs-owner");
  if (typeof question === "string") {
    if (flags.has("--no-needs-owner"))
      deferNow("--needs-owner with --no-needs-owner needs argparse");
    changes.set("owner", ASKED + pyStrip(question));
    changes.set("asked_at", local).set("rejected_decisions", "");
  } else if (flags.has("--no-needs-owner")) changes.set("owner", "no");
  return changes;
}

/** The first flag value the oracle refuses, before it strips them. */
export function badValue(changes: Map<string, string>, threads: ThreadFlags): string | undefined {
  const bad = badThreads(threads);
  if (bad !== undefined) return bad;
  if (changes.get("owner") === ASKED) return "give --needs-owner a decision";
  if ([...changes.values()].some((v) => v !== "" && !pyPrintable(v)))
    return "use single-line item values";
  return undefined;
}

/** The oracle's strip of every value. */
export function stripValues(changes: Map<string, string>): void {
  for (const [k, v] of changes) changes.set(k, pyStrip(v));
}

/** Whether the change asks the owner a question, which runs the blocked advisory in any state. */
export const asksOwner = (changes: ReadonlyMap<string, string>): boolean =>
  changes.get("owner")?.startsWith(ASKED) === true;

/** `_record_question_revision` for `--needs-owner`: a row that already asks this question and
 * holds an `Asked at` stamp keeps both cells. */
export function reviseQuestion(
  row: Row,
  extra: ReadonlyMap<string, number>,
  changes: Map<string, string>,
): void {
  if (!asksOwner(changes) || row.owner !== changes.get("owner")) return;
  if (cellOf(row, extra, "asked_at") === "") return;
  changes.delete("asked_at");
  changes.delete("rejected_decisions");
}
