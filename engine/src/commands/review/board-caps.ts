// The cap history of review rows that name no repository, and `_review_cap_actions` for one ref.
import type { PyObject } from "../landing/forge/py-json.ts";
import { safeRef } from "../shared/flat-ref.ts";
import { ledgerRefKey } from "./ledger-fields.ts";
import { reviewEntries } from "./ledger-read.ts";
import { numberedRounds, reviewOutcome, type ReviewOptions } from "./outcome.ts";
import { truthy, type Row } from "./projection.ts";
import { runKey } from "./resolutions.ts";
import { capRefKey } from "./review-rows.ts";
import { reviewRow } from "./row-types.ts";

type History = { rounds: Map<string | number, Row>; decision: Row };

/** A row as Python reads it; its repository, never text here, counts as none. */
const unscoped = (raw: PyObject): Row =>
  reviewRow(new Map([...raw].filter(([key]) => key !== "repo")), { allowFloat: true });

/** The rounds and last cap row of each ref, in the order Python walks them. */
export function histories(ledger: string): [string, History][] {
  const rounds = new Map<string, History>();
  const decisions = new Map<string, History>();
  const found = new Map<string, History>();
  const read = { events: ["review-round", "review-cap"], strict: false, refuseMark: true };
  for (const [pos, raw] of reviewEntries(ledger, read)) {
    // A repository written as text is never the board's: its plans name none.
    if (typeof raw.get("repo") === "string" || ledgerRefKey(raw.get("ref")) === null) continue;
    const key = capRefKey(raw.get("ref"));
    if (key === undefined) continue;
    const history = found.get(key) ?? { rounds: new Map<string | number, Row>(), decision: {} };
    found.set(key, history);
    const row = unscoped(raw);
    const round = raw.get("event") === "review-round";
    if (!round) {
      history.decision = row;
      decisions.set(key, history);
      continue;
    }
    const run = row.run_id;
    history.rounds.set(typeof run === "string" && runKey(run) !== undefined ? run : pos, row);
    rounds.set(key, history);
  }
  return [...new Map([...rounds, ...decisions])];
}

/** `_review_cap_actions` of one ref; `command` spells the `review-round --cap` call for a label. */
export function capActions(
  ref: string,
  { rounds, decision }: History,
  options: ReviewOptions,
  command: (label: string) => string,
  checkout: { cwd: string; env?: NodeJS.ProcessEnv | undefined },
): string[] {
  const rows = [...rounds.values()];
  const final = rounds.get(runKey(decision.worker_run) ?? "")?.cap_decision;
  // `reviewRow` admits only text for both.
  const said = truthy(final) ? final : decision.decision;
  const outcome = typeof said === "string" ? said : "";
  const count =
    numberedRounds(rows, { round_counting: options.round_counting ?? "patch" }).at(-1) ?? 0;
  const actions: string[] = [];
  if (count > options.max_rounds)
    actions.push(`${ref}: ${count} review rounds exceed cap ${options.max_rounds}`);
  const latest = rows.at(-1) ?? {};
  if (
    outcome !== "" ||
    (count >= options.max_rounds &&
      !["clean", "nonblocking"].includes(reviewOutcome(latest, count, options)))
  ) {
    const status = outcome === "" ? "decision needed" : outcome;
    const label = typeof latest.ref === "string" ? latest.ref : ref;
    actions.push(
      `${ref}: review cap ${status}; run ${command(safeRef(label, [], { cwd: checkout.cwd, env: checkout.env ?? process.env }))}`,
    );
  }
  return actions;
}
