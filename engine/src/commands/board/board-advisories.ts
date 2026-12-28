// The review advisories of the exported board (`_export_board`). The port lists no threads, so
// `protocol.review_actions` has no targets: only the cap actions of rows without a repository are
// left, and no thread gets a surface rule.
import { dirname, join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { shellQuote } from "../../supervision/text.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { ledgerRefKey } from "../review/ledger-fields.ts";
import { reviewEntries } from "../review/ledger-read.ts";
import { readAssetsFile } from "../review/node-round-helpers.ts";
import { numberedRounds, reviewOutcome, type ReviewOptions } from "../review/outcome.ts";
import { truthy, type Row } from "../review/projection.ts";
import { runKey } from "../review/resolutions.ts";
import { capRefKey } from "../review/review-rows.ts";
import { reviewOptions } from "../review/round-options.ts";
import { projectOptions } from "../review/round-policy.ts";
import { reviewRow } from "../review/row-types.ts";
import { checkoutRoot } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import type { Parsed } from "./args.ts";
import type { BoardEnv } from "./sandbox.ts";

const unprintable = pythonRegex(String.raw`[^\x20-\x7e]`);
type History = { rounds: Map<string | number, Row>; decision: Row };

/** A row as Python reads it; its repository, never text here, counts as none. */
const unscoped = (raw: PyObject): Row =>
  reviewRow(new Map([...raw].filter(([key]) => key !== "repo")), { allowFloat: true });

/** The rounds and last cap row of each ref, in the order Python walks them. */
function histories(ledger: string): [string, History][] {
  const rounds = new Map<string, History>();
  const decisions = new Map<string, History>();
  const found = new Map<string, History>();
  const read = { events: ["review-round", "review-cap"], strict: false };
  for (const [pos, raw] of reviewEntries(ledger, read)) {
    // A repository written as text is never the board's: its plans name none.
    if (typeof raw.get("repo") === "string" || ledgerRefKey(raw.get("ref")) === null) continue;
    const key = capRefKey(raw.get("ref"));
    if (key === undefined) continue;
    const history = found.get(key) ?? { rounds: new Map(), decision: {} };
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
function capActions(
  ref: string,
  { rounds, decision }: History,
  options: ReviewOptions,
  command: (label: string) => string,
): string[] {
  const rows = [...rounds.values()];
  const final = rounds.get(runKey(decision.worker_run) ?? "")?.cap_decision;
  // `reviewRow` admits only text for both.
  const said = truthy(final) ? final : decision.decision;
  const outcome = typeof said === "string" ? said : "";
  const count = numberedRounds(rows, options).at(-1) ?? 0;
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
    actions.push(`${ref}: review cap ${status}; run ${command(label)}`);
  }
  return actions;
}

/** The `advisory:` notes Python appends to a board page that lists plans. */
export function reviewAdvisories(env: BoardEnv, parsed: Parsed): string[] {
  const assetsPath = resolve(env.cwd, env.assetsPath);
  const ledger = join(dirname(assetsPath), "ledger.jsonl");
  const found = histories(ledger);
  if (found.length === 0) return [];
  const vars = env.env ?? process.env;
  const options = reviewOptions(
    readAssetsFile(assetsPath),
    projectOptions(checkoutRoot(env.cwd, vars), false),
  );
  const assets = parsed.flags.get("--assets");
  const command = (label: string) => {
    const words = ["orch.py", "review-round", "--cap", "--ref", label, "--ledger", ledger];
    if (typeof assets === "string") words.push("--assets", assets);
    return words.map(shellQuote).join(" ");
  };
  return found
    .flatMap(([ref, history]) => capActions(ref, history, options, command))
    .map((action) =>
      unprintable.test(action)
        ? deferNow("board review advisory text needs Python")
        : "advisory: " + action,
    );
}
