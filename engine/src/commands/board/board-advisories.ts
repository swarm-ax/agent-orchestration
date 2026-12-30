// The review advisories of the exported board (`_export_board`). The port lists no threads, so
// `protocol.review_actions` has no targets: only the cap actions of rows without a repository are
// left, and no thread gets a surface rule.
import { dirname, join, resolve } from "node:path";

import { contextSignals, prepareContextRefresh } from "../../supervision/context-refresh.ts";
import { shellQuote } from "../../supervision/text.ts";
import { capActions, histories } from "../review/board-caps.ts";
import { readAssetsFile } from "../review/node-round-helpers.ts";
import { reviewOptions } from "../review/round-options.ts";
import { projectOptions } from "../review/round-policy.ts";
import { checkoutRoot } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import { hasLoneSurrogate } from "./board-decisions.ts";

type Host = { assetsPath: string; cwd: string; env?: NodeJS.ProcessEnv | undefined };

/** The `advisory:` notes Python appends to a board page that lists plans. */
export function reviewAdvisories(env: Host, assets: string | true | undefined): string[] {
  const assetsPath = resolve(env.cwd, env.assetsPath);
  const ledger = join(dirname(assetsPath), "ledger.jsonl");
  const found = histories(ledger);
  if (found.length === 0) return [];
  const vars = env.env ?? process.env;
  const policy = reviewOptions(
    readAssetsFile(assetsPath),
    projectOptions(checkoutRoot(env.cwd, vars), false),
  );
  // A literal of the reader's own type: handing the wider record on would copy it natively.
  const options: Parameters<typeof capActions>[2] = {
    max_rounds: policy.max_rounds,
    stop_on_regression: policy.stop_on_regression,
    after_cap_blocking: policy.after_cap_blocking,
    block_followups_before_cap: policy.block_followups_before_cap === true,
    round_counting: policy.round_counting ?? "patch",
    block_other_in_delta: policy.block_other_in_delta,
  };
  const command = (label: string) => {
    const words = ["orch.py", "review-round", "--cap", "--ref", label, "--ledger", ledger];
    if (typeof assets === "string") words.push("--assets", assets);
    return words.map(shellQuote).join(" ");
  };
  return found
    .flatMap(([ref, history]) => capActions(ref, history, options, command, env))
    .map((action) => {
      if (hasLoneSurrogate(action)) deferNow("board review advisory text needs Python");
      return "advisory: " + action;
    });
}

export function contextNotes(
  host: Host & { home: string },
  ownedPlans: (thread: string) => readonly string[],
  now: string,
): string[] {
  const env = host.env ?? process.env;
  const signals = contextSignals(env);
  const thread = signals.thread;
  if (thread === undefined) return [];
  const refresh = prepareContextRefresh(
    { ...host, assetsPath: resolve(host.cwd, host.assetsPath), env },
    signals,
    () => ownedPlans(thread),
    now,
  );
  return refresh === undefined ? [] : [refresh.action];
}
