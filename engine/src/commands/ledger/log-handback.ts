// Handbacks whose only ledger row is their implementer select. Everything else remains Python's.
import { preference } from "../../core/assets.ts";
import { parsePme } from "../review/ledger-fields.ts";
import { deferNow } from "../shared/result.ts";
import { runKey } from "../shared/run-id.ts";
import { rowStampUs } from "./audit-receipts.ts";
import type { Target } from "./common.ts";
import type { LogAssets } from "./log-assets.ts";
import { handbackSelection } from "./log-handback-select.ts";
import type { LogCheckout } from "./log-repo.ts";
import { text, type Flags } from "./log-text.ts";

const isHandback = (flags: Flags): boolean =>
  ["incomplete", "blocked-design"].includes(text(flags, "--outcome"));

function recent(row: Record<string, unknown>, assets: LogAssets, now: string): void {
  const before = rowStampUs(row.ts)?.date.getTime() ?? Number.NaN;
  const after = rowStampUs(now)?.date.getTime() ?? Number.NaN;
  const elapsed = after - before;
  if (
    assets.assets.has("harnesses") ||
    preference(assets.assets, "select.early_handback_window_hours") !== undefined ||
    !Number.isSafeInteger(elapsed) ||
    elapsed <= 0 ||
    elapsed >= 86400000
  )
    deferNow("handback receipt age needs Python");
}

function effectiveFrom(row: Record<string, unknown>, assets: LogAssets, now: string): string {
  recent(row, assets, now);
  const { effective, provider, model, effort } = row;
  if (typeof effective === "string" && effective !== "") return effective;
  if (
    effective !== undefined &&
    effective !== null &&
    effective !== false &&
    effective !== 0 &&
    effective !== ""
  )
    return deferNow("handback effective rung needs Python");
  if (
    typeof provider !== "string" ||
    provider === "" ||
    typeof model !== "string" ||
    model === "" ||
    typeof effort !== "string" ||
    effort === ""
  )
    return deferNow("handback effective rung needs Python");
  return `${provider}:${model}@${effort}`;
}

/** A stable one-row snapshot is checked again under the writers' lock. */
export function handbackCheck(
  flags: Flags,
  event: string,
  target: Target,
  checked: LogCheckout,
  repo: string,
  ref: string,
  assets: LogAssets,
  now: string,
): { check: () => boolean; effective: string } | undefined {
  if (!isHandback(flags)) return undefined;
  const run = text(flags, "--run-id");
  if (
    event !== "complete" ||
    text(flags, "--role") !== "implementer" ||
    !flags.has("--repo") ||
    ref === "" ||
    runKey(run) === undefined ||
    flags.has("--handback") ||
    flags.has("--failure-class")
  )
    deferNow("handback receipt needs Python");
  const { row, check } = handbackSelection(target, checked, repo, ref, run);
  const effective = text(flags, "--effective") || effectiveFrom(row, assets, now);
  if (parsePme(effective) === undefined) deferNow("handback effective rung needs Python");
  return { check, effective };
}
