// The parts of `exhaust`'s reselection around the ranking (#618 O1): `_record_resume_lines` over `record_followup` for a hold, and the `followup due:` lines.
import { dirname, join } from "node:path";

import { pausedFollowups } from "../../commands-routing/followup-pauses.ts";
import { selectJournal } from "../../commands-routing/select-journal.ts";
import type { YamlMap, YamlValue } from "../../core/entry.ts";
import { dueFollowups, expired } from "../../outcomes/followups.ts";
import type * as models from "../../reviewer-selection/entry.ts";
import { deferNow } from "../shared/result.ts";
import type { Now } from "./exhaust-reset.ts";
import { editFollowups, pyEqual } from "./followups-edit.ts";

export type Resume = { text: string; line: string; recorded: "recorded" | "in place" };

const BOOKKEEPING = new Set(["recorded_at", "seen_at"]);

/** The one resume entry of `ref`. Python stamps an undated row on any write, so those defer. */
function existingResume(
  rows: readonly YamlValue[],
  ref: string,
  assets: YamlMap,
  now: models.Now,
): number {
  let found = -1;
  for (const [index, row] of rows.entries()) {
    if (!(row instanceof Map)) deferNow("a follow-up is not a mapping");
    expired(row, assets, now);
    if (row.get("kind") !== "resume") continue;
    if (typeof row.get("ref") !== "string") deferNow("a follow-up ref needs Python");
    if (found < 0 && row.get("ref") === ref) found = index;
  }
  return found;
}

const sameFields = (old: YamlMap, entry: YamlMap): boolean =>
  [...old.keys()].every((key) => BOOKKEEPING.has(String(key)) || entry.has(key)) &&
  [...entry].every(([key, item]) => pyEqual(old.get(key), item));

export function recordResume(
  text: string,
  now: Now,
  ref: string,
  needs: string,
  after: string,
): Resume {
  const fields = { kind: "resume", ref, needs, after, on_recovery: true };
  const entry: YamlMap = new Map();
  for (const [key, item] of Object.entries(fields)) entry.set(key, item);
  const clock = { ms: now.ms, offsetMinutes: now.off };
  let verb = "recorded";
  const edited = editFollowups(text, now.ts, (assets, rows) => {
    const index = existingResume(rows, ref, assets, clock);
    const old = rows[index];
    if (old instanceof Map && sameFields(old, entry)) {
      verb = "already scheduled";
      return;
    }
    const stamped = new Map(entry).set("recorded_at", now.ts);
    if (old === undefined) rows.push(stamped);
    else {
      rows[index] = stamped;
      verb = "updated";
    }
  });
  if (edited.status !== "ok") deferNow("resume follow-up needs Python");
  const tail = verb === "updated" ? "; reschedule its wakeup" : "";
  const line = `followup ${verb}: [resume] ${ref} (needs ${needs}, after ${after})${tail}`;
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
