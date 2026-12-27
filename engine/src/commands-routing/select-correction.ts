import { resolve } from "node:path";

import { budgetHistory } from "../commands-dispatch/verdict-holds.ts";
import { PyValueError } from "../commands/landing/forge/errors.ts";
import type { Target } from "../commands/landing/ports.ts";
import { capTargetOptions } from "../commands/landing/preflight.ts";
import { correctionEnabled, numberedRounds } from "../commands/review/outcome.ts";
import { truthy } from "../commands/review/projection.ts";
import { isCommitSha } from "../commands/review/refs.ts";
import { runKey } from "../commands/review/resolutions.ts";
import { reviewOptions } from "../commands/review/round-options.ts";
import type { ReviewerCall } from "./reviewer-select.ts";
import type { SelectCorrection } from "./select-holds.ts";
import type { SelectHost } from "./select-host.ts";
import { replay } from "./select-replay.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

const unsupported = (): never => deferNow("final review correction policy");
export type Replay = {
  range: NonNullable<ReviewerCall["range"]>;
  host: SelectHost;
  env: RoutingEnv;
  call: ReviewerCall;
  root: string;
};

/** The target controls the correction budget. The checkout still controls the legacy cap. */
export function selectCorrection(target: Target, input: Replay): SelectCorrection | undefined {
  const { range, host, env, call } = input;
  if (!range.final) return undefined;
  const options = capTargetOptions(host.assets, target, (policy) => {
    const view = { map: host.assets, text: "", harness: call.context.harness };
    const active = reviewOptions(view, policy);
    if (correctionEnabled(active)) {
      const file = host.journal.readFile(resolve(env.cwd, env.assetsPath));
      if (file.kind !== "file") deferNow("review assets unavailable");
      reviewOptions(
        { ...view, text: new TextDecoder("utf-8", { fatal: true }).decode(file.bytes) },
        policy,
      );
    }
    const { max_rounds, round_counting, on_cap, post_cap_fix_review } = active;
    if (typeof on_cap !== "string" || typeof post_cap_fix_review !== "string") return unsupported();
    return { max_rounds, round_counting: round_counting ?? "patch", on_cap, post_cap_fix_review };
  });
  if (!correctionEnabled(options)) return undefined;
  const { max_rounds, round_counting } = options;
  if (typeof max_rounds !== "number" || (round_counting !== "patch" && round_counting !== "review"))
    return unsupported();
  return (rounds, subject, caps) => {
    if (rounds.some((row) => row.has("cap_decision") || row.has("cap_cycle"))) return unsupported();
    const history = budgetHistory(rounds, subject);
    const counts = numberedRounds(history, { round_counting });
    const spend = history.find((_, i) => (counts[i] ?? 0) >= max_rounds);
    if (!spend) return undefined;
    if (
      !target.fresh ||
      target.moved ||
      target.tip !== range.base ||
      range.base === range.head ||
      !isCommitSha(range.head)
    )
      return unsupported();
    const run = runKey(spend.run_id);
    if (run === undefined || ![spend.base, spend.head, spend.implementer].every(truthy))
      return "restore the ordinary review that exhausted max_rounds with its full range and implementer, then retry";
    try {
      return replay(input, spend, run, caps, subject.repo);
    } catch (error) {
      if (error instanceof PyValueError) return error.message;
      throw error;
    }
  };
}
