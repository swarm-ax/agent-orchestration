// The row fields an `item` change sets from its flags (`_item_changes`), with the owner question
// `--needs-owner` asks and the stamp `_record_question_revision` writes beside it.
import { pyStrip } from "../../commands-plans/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { stripRefListCredentials } from "../../plan-catalog/ref-credentials.ts";
import type { Flags } from "../shared/argv.ts";
import { deferNow } from "../shared/result.ts";
import { cellOf, pyPrintable } from "./item-meta.ts";
import { badThreads, threadsCell, type ThreadFlags } from "./item-threads.ts";
import { OWNER, type Row } from "./table.ts";

const ASKED = "yes: ";
const AUTHORITY = pythonRegex(String.raw`^[^:]*://([^/?#]*)`);
const CHECKED_HOST = pythonRegex(String.raw`[\[\]]|[^\x20-\x7e]`);

/** urlsplit checks a bracketed or non-ASCII host, which the port does not model. */
const plainAuthority = (url: string): void => {
  if (CHECKED_HOST.test(AUTHORITY.exec(url)?.[1] ?? "")) deferNow("--ref URL needs argparse");
};

/** argparse's `--ref` rewrite (`strip_ref_list_credentials`), and whether it changed the value. */
export function cleanRef(flags: Flags): [Flags, boolean] {
  const raw = flags.get("--ref");
  if (typeof raw !== "string") return [flags, false];
  const ref = stripRefListCredentials(raw, plainAuthority);
  return ref === raw ? [flags, false] : [new Map([...flags, ["--ref", ref]]), true];
}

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
  for (const [k, v] of Array.from(changes)) changes.set(k, pyStrip(v));
}

/** Whether the change asks the owner a question, which runs the blocked advisory in any state. */
export const asksOwner = (changes: ReadonlyMap<string, string>): boolean =>
  changes.get("owner")?.startsWith(ASKED) === true;

/**
 * `_record_question_revision`. A row that already asks the `--needs-owner` question and holds an
 * `Asked at` stamp keeps both cells. A state change that `reopens` the row (takes it out of done)
 * then stamps `Asked at` with `local` when the row is left asking a question.
 */
export function reviseQuestion(
  row: Row,
  extra: ReadonlyMap<string, number>,
  changes: Map<string, string>,
  reopens: boolean,
  local: string,
): void {
  const asked = cellOf(row, extra, "asked_at") !== "";
  if (asksOwner(changes) && row.owner === changes.get("owner") && asked) {
    changes.delete("asked_at");
    changes.delete("rejected_decisions");
  }
  if (reopens && OWNER.exec(changes.get("owner") ?? row.owner)?.[2] !== undefined)
    changes.set("asked_at", local);
}
