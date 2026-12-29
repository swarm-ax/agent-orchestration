// `orch_backlog_board.board_ranking` and `orch_friction_signal.filing_proposal` for `board_cmd`.
import { dirname, join, resolve } from "node:path";

import { assetsText, backlogRows } from "../../backlog/host-files.ts";
import { UnsupportedBacklog } from "../../backlog/identity.ts";
import { parseInstant, PLAN_LINE_MAX } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { pathFlag, type Parsed } from "./args.ts";
import { boardRanking } from "./backlog-board.ts";
import type { Plan } from "./board-plans.ts";
import { filingProposal } from "./friction-signal.ts";
import type { BoardEnv } from "./sandbox.ts";

export type BacklogResult = {
  lines: readonly string[];
  notes: readonly string[];
  proposal: [label: string, closedRef: string | null] | null;
};
export type Backlog = (plans: readonly Plan[], nowIso: string) => BacklogResult;

const empty: BacklogResult = { lines: [], notes: [], proposal: null };

function retryFlags(parsed: Parsed) {
  const assets = pathFlag(parsed, "--assets");
  const plansDir = pathFlag(parsed, "--plans-dir");
  const now = parsed.flags.get("--now");
  return {
    ...(assets === undefined ? {} : { assets }),
    ...(plansDir === undefined ? {} : { plansDir }),
    ...(typeof now === "string" ? { now } : {}),
  };
}

/** The `action:` filing-proposal clause for `_board_decision`, or empty when none fits. */
export function boardProposal(
  proposal: BacklogResult["proposal"],
  parts: readonly string[],
  full: boolean,
): string {
  if (proposal === null) return "";
  const used =
    "action: ".length + parts.reduce((sum, part) => sum + Array.from(part).length + 2, 0);
  return filingProposal(proposal[0], proposal[1] ?? "", PLAN_LINE_MAX - used, full);
}

function readInputs(assetsFile: string, hasAssets: boolean) {
  if (!hasAssets) return { rows: [], text: "" };
  try {
    return {
      rows: backlogRows(join(dirname(assetsFile), "ledger.jsonl")),
      text: assetsText(assetsFile),
    };
  } catch (error) {
    if (error instanceof UnsupportedBacklog) return deferNow(error.message);
    throw error;
  }
}

export function boardBacklog(env: BoardEnv, parsed: Parsed, hasAssets: boolean): Backlog {
  const assetsFile = resolve(env.cwd, env.assetsPath);
  const full = parsed.flags.has("--full");
  const mine = parsed.flags.has("--mine");
  const retry = retryFlags(parsed);
  const locale = env.env ?? process.env;
  return (plans, nowIso) => {
    if (plans.some((plan) => plan.holds.length > 0 && plan.pauseReasons === undefined))
      deferNow("plan pause URL needs Python");
    if (!hasAssets && plans.length === 0) return empty;
    const instant = parseInstant(nowIso);
    if (instant === undefined || !Number.isSafeInteger(instant.micros))
      return deferNow("time needs Python");
    const { rows, text } = readInputs(assetsFile, hasAssets);
    const entries = rows.map(({ line, row }) => [line - 1, row] as const);
    const ledgerSources = new Map(rows.map(({ line, source }) => [line - 1, source]));
    const records = new Map(plans.map((plan) => [plan.slug, [plan, {}] as const]));
    const result = boardRanking({
      entries,
      ledgerSources,
      plans: records,
      assetsText: text,
      now: instant.micros,
      options: { reconcile: false },
      flags: { full, mine, reconcile: false, retry },
      locale,
    });
    return { lines: result.lines, notes: result.notes, proposal: result.proposal };
  };
}
