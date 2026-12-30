import { resolve } from "node:path";

import type { Target } from "../commands/landing/ports.ts";
import { capTargetOptions } from "../commands/landing/preflight.ts";
import { correctionEnabled } from "../commands/review/outcome.ts";
import { reviewOptions } from "../commands/review/round-options.ts";
import type { ReviewerCall } from "./reviewer-select.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export { deferNow } from "./types.ts";
export const unsupported = (): never => deferNow("final review correction policy");

export type Replay = {
  range: NonNullable<ReviewerCall["range"]>;
  host: SelectHost;
  env: RoutingEnv;
  call: ReviewerCall;
  root: string;
  filterAuthors: (authors: ReadonlySet<unknown>, repo: string) => void;
};

export type CorrectionBudget = {
  max_rounds: number;
  round_counting: "patch" | "review";
  after_cap_nonblocking: readonly string[];
  block_other_in_delta: unknown;
};

/** The target controls the correction budget. The checkout still controls the legacy cap. */
export function correctionBudget(target: Target, input: Replay): CorrectionBudget | undefined {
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
    const { after_cap_nonblocking, block_other_in_delta } = active;
    if (
      !Array.isArray(after_cap_nonblocking) ||
      !after_cap_nonblocking.every((item): item is string => typeof item === "string") ||
      typeof block_other_in_delta !== "boolean"
    )
      return unsupported();
    return {
      max_rounds,
      round_counting: round_counting ?? "patch",
      on_cap,
      post_cap_fix_review,
      after_cap_nonblocking,
      block_other_in_delta,
    };
  });
  if (!correctionEnabled(options)) return undefined;
  const { max_rounds, round_counting, after_cap_nonblocking, block_other_in_delta } = options;
  if (
    typeof max_rounds !== "number" ||
    (round_counting !== "patch" && round_counting !== "review") ||
    !Array.isArray(after_cap_nonblocking) ||
    !after_cap_nonblocking.every((item): item is string => typeof item === "string")
  )
    return unsupported();
  return { max_rounds, round_counting, after_cap_nonblocking, block_other_in_delta };
}
