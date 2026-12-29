import { cloneMap } from "../commands/assets/followups-archive.ts";
import { editFollowups, pyEqual } from "../commands/assets/followups-edit.ts";
import { toGatePy, type PyObject } from "../commands/assets/followups-read.ts";
import { gateFollowup } from "../commands/ledger/gate-rows.ts";
import { truthy as pyTruthy } from "../commands/review/projection.ts";
import { parseYaml, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { poolNeed } from "../outcomes/need-offer.ts";
import { hasFollowupDate } from "./defer-after.ts";
import { deferNow } from "./types.ts";

const fusOf = (doc: YamlValue | null): YamlValue[] =>
  doc instanceof Map && Array.isArray(doc.get("followups"))
    ? (doc.get("followups") as YamlValue[])
    : [];
const isResume = (fu: YamlValue, ref: string): fu is YamlMap =>
  fu instanceof Map && fu.get("kind") === "resume" && fu.get("ref") === ref;
export type HoldEdit = {
  ref: string;
  needs: string;
  after: string | undefined;
  onRecovery: boolean;
  stamp: string;
  argv: readonly string[];
  poolId?: (id: string) => string;
};

function sameEntry(existing: YamlMap, desired: YamlMap): boolean {
  const fields = cloneMap(existing);
  fields.delete("recorded_at");
  fields.delete("seen_at");
  return pyEqual(fields, desired);
}

export function planEdit(
  hold: HoldEdit,
  assets: YamlMap,
  text: string,
  poolId: (id: string) => string,
): { text: string; edit: boolean; inPlace: boolean; line: string } {
  const { ref, needs, after, onRecovery, stamp } = hold;
  const desired: YamlMap = new Map([
    ["kind", "resume"],
    ["ref", ref],
    ["needs", needs],
  ]);
  const hasAfter = after !== undefined && after !== "";
  if (hasAfter) desired.set("after", after);
  if (onRecovery) desired.set("on_recovery", true);
  const label = `[resume] ${ref} (needs ${needs}${hasAfter ? `, after ${after}` : ""})`;
  const entries = fusOf(assets);
  if (
    entries.some(
      (fu) => fu instanceof Map && fu.get("kind") === "resume" && typeof fu.get("ref") !== "string",
    )
  )
    deferNow("non-string resume ref");
  const existing = entries.find((fu): fu is YamlMap => isResume(fu, ref));
  if (existing !== undefined && hasFollowupDate(existing) && sameEntry(existing, desired))
    return { text, edit: false, inPlace: true, line: `followup already scheduled: ${label}` };

  const stored = cloneMap(desired).set("needs", poolNeed(needs, poolId));
  const result = editFollowups(text, stamp, (_assets, followups) => {
    for (const [i, fu] of followups.entries())
      if (fu instanceof Map && !hasFollowupDate(fu))
        followups[i] = cloneMap(fu).set("seen_at", stamp);
    const i = followups.findIndex((fu) => isResume(fu, ref));
    const previous = followups[i];
    const stamped = cloneMap(stored).set("recorded_at", stamp);
    if (i < 0) followups.push(stamped);
    else if (
      previous instanceof Map &&
      (!pyTruthy(previous.get("recorded_at")) || !sameEntry(previous, stored))
    )
      followups[i] = stamped;
  });
  if (result.status !== "ok") deferNow(result.status === "defer" ? result.reason : result.message);
  return {
    text: result.text,
    edit: true,
    inPlace: existing !== undefined,
    line:
      existing === undefined
        ? `followup recorded: ${label}`
        : `followup updated: ${label}; reschedule its wakeup`,
  };
}

export function prepareHoldGates(
  text: string,
  hold: HoldEdit,
): { map: YamlMap; text: string; followups: PyObject[] } {
  const parsed = parseYaml(text);
  const followups = fusOf(parsed)
    .filter(
      (e): e is YamlMap =>
        isResume(e, hold.ref) &&
        (e.get("after") ?? null) === (hold.after ?? null) &&
        e.get("needs") === hold.needs,
    )
    .map(toGatePy);
  followups.forEach(gateFollowup);
  return { map: parsed instanceof Map ? parsed : new Map<string, YamlValue>(), text, followups };
}
