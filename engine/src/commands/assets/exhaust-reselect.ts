// The parts of `exhaust`'s reselection around the ranking (#618 O1): `_record_resume_lines` over `record_followup` for a hold, and the `followup due:` lines.
import { dirname, join } from "node:path";

import { pausedFollowups } from "../../commands-routing/followup-pauses.ts";
import { selectJournal } from "../../commands-routing/select-journal.ts";
import type { YamlMap, YamlValue } from "../../core/entry.ts";
import { dueFollowups, expired } from "../../outcomes/followups.ts";
import { poolNeed } from "../../outcomes/need-offer.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { deferNow } from "../shared/result.ts";
import type { Now } from "./exhaust-reset.ts";
import { editFollowups, pyEqual } from "./followups-edit.ts";

export type Resume = { text: string; line: string; recorded: "recorded" | "in place" };

const BOOKKEEPING = new Set(["recorded_at", "seen_at"]);

function dated(row: YamlMap, assets: YamlMap, now: models.Now): boolean {
  if (["recorded_at", "after", "seen_at"].every((key) => !models.truthy(row.get(key))))
    return false;
  expired(row, assets, now);
  return true;
}

function resumeIndex(rows: readonly YamlValue[], ref: string): number {
  let found = -1;
  for (const [index, row] of rows.entries()) {
    if (!(row instanceof Map)) deferNow("a follow-up is not a mapping");
    if (row.get("kind") !== "resume") continue;
    const key = row.get("ref");
    if (typeof key !== "string") deferNow("a follow-up ref needs Python");
    if (found < 0 && key === ref) found = index;
  }
  return found;
}

function stampUnseen(assets: YamlMap, rows: YamlValue[], now: Now, clock: models.Now): void {
  for (const [index, row] of rows.entries()) {
    if (!(row instanceof Map) || dated(row, assets, clock)) continue;
    const stamped: YamlMap = new Map();
    row.forEach((value, key) => stamped.set(key, value));
    rows[index] = stamped.set("seen_at", now.ts);
  }
}

const sameFields = (old: YamlMap, entry: YamlMap): boolean =>
  [...old.keys()].every((key) => BOOKKEEPING.has(String(key)) || entry.has(key)) &&
  [...entry].every(([key, item]) => pyEqual(old.get(key), item));

export function recordResume(
  text: string,
  now: Now,
  ref: string,
  needs: string,
  after: string | undefined,
  poolId?: (provider: string) => string,
): Resume {
  const fields = {
    kind: "resume",
    ref,
    needs,
    ...(after === undefined ? {} : { after }),
    on_recovery: true,
  };
  const entry: YamlMap = new Map();
  for (const [key, item] of Object.entries(fields)) entry.set(key, item);
  const clock = { ms: now.ms, offsetMinutes: now.off };
  let verb = "recorded";
  const edited = editFollowups(text, now.ts, (assets, rows) => {
    const index = resumeIndex(rows, ref);
    const old = rows[index];
    if (old instanceof Map && dated(old, assets, clock) && sameFields(old, entry)) {
      verb = "already scheduled";
      return;
    }
    stampUnseen(assets, rows, now, clock);
    const stored = new Map(entry).set("needs", poolNeed(needs, poolId));
    const stamped = new Map(stored).set("recorded_at", now.ts);
    if (old === undefined) rows.push(stamped);
    else {
      if (!(old instanceof Map && sameFields(old, stored) && models.truthy(old.get("recorded_at"))))
        rows[index] = stamped;
      verb = "updated";
    }
  });
  if (edited.status !== "ok") deferNow("resume follow-up needs Python");
  const tail = verb === "updated" ? "; reschedule its wakeup" : "";
  const when = after === undefined ? "" : `, after ${after}`;
  const line = `followup ${verb}: [resume] ${ref} (needs ${needs}${when})${tail}`;
  return { text: edited.text, line, recorded: verb === "recorded" ? "recorded" : "in place" };
}

/** `due_followups` minus paused work, as the lines below a worker dispatch. */
export function dueLines(input: {
  catalog: models.Catalog;
  assets: YamlMap;
  path: string;
  pairs: readonly string[];
  now: models.Now;
  poolId: (provider: string) => string;
}): string[] {
  const { catalog, assets, pairs, now, poolId } = input;
  const due = dueFollowups(catalog, assets, pairs, now, undefined, poolId);
  const plans = join(dirname(input.path), "plans");
  return due.lines(pausedFollowups(plans, due.entries, selectJournal().journal));
}
