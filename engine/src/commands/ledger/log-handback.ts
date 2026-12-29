// Attribute a log completion to one implementer selection, then let log build and append the row.
import { pyTruthy } from "../landing/forge/py-value.ts";
import { parsePme } from "../review/ledger-fields.ts";
import { deferNow } from "../shared/result.ts";
import { runKey } from "../shared/run-id.ts";
import { safeRef, type Attempt, type Row } from "./attempt.ts";
import { receiptEffective, requireRecentReceipt } from "./log-handback-receipt.ts";
import { handbackSelection } from "./log-handback-select.ts";
import type { LogCheckout } from "./log-repo.ts";
import { checkSelect, CORE, type placeOf } from "./log-select.ts";
import { text, type Flags } from "./log-text.ts";

/** The receipt's provider decides whether Python uses it in place of the ordinary log selection. */
function carriedSelection(
  attempt: Attempt,
  receipt: ReturnType<typeof handbackSelection>,
  own: object,
): Row {
  const { select, complete } = attempt;
  if (select?.line !== receipt.select.line || complete?.line !== receipt.complete?.line)
    return deferNow("handback attempt changed or uses another ledger key");
  const override = pyTruthy(receipt.merged.get("provider"));
  const row = new Map(select.row);
  if (override && complete !== undefined) {
    receipt.overrides.forEach((value, key) => {
      row.set(key, value);
    });
    const line = ["rubric", "quota_multiplier"]
      .map((key) => receipt.sources.get(key) ?? select.line)
      .join("\n");
    checkSelect({ row, line }, own);
  }
  const source = override ? receipt.merged : receipt.select.row;
  for (const key of CORE) if (!pyTruthy(source.get(key))) row.delete(key);
  return row;
}

export function handbackCheck(
  flags: Flags,
  event: string,
  checked: LogCheckout,
  { target, repo, item, attempt, assets, ts }: ReturnType<typeof placeOf>,
): { check: () => boolean; effective: string; prior: Row } | undefined {
  const outcome = text(flags, "--outcome");
  if (outcome !== "incomplete" && outcome !== "blocked-design") return undefined;
  const run = text(flags, "--run-id");
  const ref = item.ref;
  if (
    event !== "complete" ||
    text(flags, "--role") !== "implementer" ||
    !flags.has("--repo") ||
    !safeRef(ref) ||
    text(flags, "--ref") !== ref ||
    runKey(run) === undefined ||
    flags.has("--handback") ||
    flags.has("--failure-class")
  )
    deferNow("handback receipt needs Python");
  const receipt = handbackSelection(target, checked, { repo, ref, run, outcome });
  const given = text(flags, "--effective");
  if (given === "" || receipt.complete !== undefined)
    requireRecentReceipt(receipt.select.row, assets, ts);
  const effective = flags.has("--effective") ? given : receiptEffective(receipt.merged);
  if (parsePme(effective) === undefined) deferNow("handback effective rung needs Python");
  return { check: receipt.check, effective, prior: carriedSelection(attempt, receipt, item.own) };
}
