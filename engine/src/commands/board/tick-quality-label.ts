import { createHash, randomUUID } from "node:crypto";

import { pythonRegex } from "../../parity/regex.ts";
import { forgeMatches } from "../../plan-catalog/pauses.ts";
import { trimNoBom } from "../../plan-catalog/queries.ts";
import type { SelectedBlock } from "../../supervision/entry.ts";
import { pyDumps } from "../../supervision/text.ts";
// Pure builders for stalled-claim quality-ledger rows (`_usage_item_label`, `_clean_ref`,
// `orch_usage.thread_key`, and `_quality_claim_rows`).
import { rowLine } from "../ledger/note.ts";
import type { Time } from "./state.ts";

const PLAIN_RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:/-]+\Z`);
const FS_PATH = pythonRegex(String.raw`^(?:[/~\\]|\.\.?/|[A-Za-z]:)`);
const SAFE_REF = pythonRegex(String.raw`^[A-Za-z0-9._#:-]\Z`);
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const FRACTION = pythonRegex(String.raw`\.[0-9]+(?=(?:Z|[+-]))`);

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** `_clean_ref`: the ledger's historical key for an item label. */
function cleanRef(ref: string): string {
  let label = trimNoBom(ref);
  if (FS_PATH.test(label)) {
    let end = label.length;
    while (end > 0 && "/\\".includes(label.charAt(end - 1))) end--;
    const slash = Math.max(
      label.slice(0, end).lastIndexOf("/"),
      label.slice(0, end).lastIndexOf("\\"),
    );
    label = label.slice(slash + 1, end);
  }
  let spelled = "";
  let gap = false;
  for (const ch of label) {
    const safe = SAFE_REF.test(ch);
    if (safe || !gap) spelled += safe ? ch : "-";
    gap = !safe;
  }
  let [start, stop] = [0, spelled.length];
  while (start < stop && spelled.charAt(start) === "-") start++;
  while (stop > start && spelled.charAt(stop - 1) === "-") stop--;
  const cut = spelled.slice(start, stop).slice(0, 64);
  return cut === "" ? "item" : cut;
}

/** `_clean_ref(_usage_item_label(row))`. */
export function itemLabel(id: string, ref: string): string {
  const { hits } = forgeMatches(ref);
  const label = trimNoBom(ref);
  if (hits.length === 1 && hits[0]?.m[4] === undefined) {
    return cleanRef("#" + (hits[0]?.m[3] ?? ""));
  }
  if (hits.length > 0 || !PLAIN_RUN_ID.test(label) || label.includes("/")) {
    return cleanRef(id);
  }
  return cleanRef(label);
}

/** `orch_usage.thread_key` for ASCII printable IDs. */
function threadKey(thread: string | null): string | undefined {
  if (typeof thread !== "string" || trimNoBom(thread) === "" || !PRINTABLE.test(thread)) {
    return undefined;
  }
  return sha256(thread);
}

export function buildQualityRows(
  namespace: string,
  selected: readonly SelectedBlock[],
  labels: ReadonlyMap<string, string>,
  when: Time,
): Record<string, string>[] {
  const ts = when.stamp.replace(FRACTION, "");
  const rows = new Map<string, Record<string, string>>();
  for (const block of selected) {
    const identity = threadKey(block.owner);
    if (identity === undefined) continue;
    for (const alert of block.assignments) {
      if (alert.classification !== "stalled") continue;
      const key = `${block.key}:${alert.plan}:${alert.item}`;
      const claim = sha256(pyDumps([namespace, "stalled-tick", identity, key, when.day]));
      const ref = labels.get(`${alert.plan}\0${alert.item}`) ?? cleanRef(alert.item);
      rows.set(claim, {
        event: "stalled-tick",
        ts,
        thread_key: identity,
        claim,
        classification: "stalled",
        ref,
      });
    }
  }
  return [...rows.values()];
}

export function formatQualityLines(
  rows: readonly Record<string, string>[],
  host: string,
  version: string,
): string[] {
  return rows.map((row) =>
    rowLine({
      ...row,
      host_id: host,
      idempotency_key: randomUUID().replaceAll("-", ""),
      skill_version: version,
    }),
  );
}
