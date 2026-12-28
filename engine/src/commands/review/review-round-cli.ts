// #617 B7a P10a: CLI adapter for `orch.py review-round` wired through Slice B (under `ts` only).
import { parseReviewRound } from "../shared/namespace.ts";
import { deferralReason } from "../shared/result.ts";
import { deferCapFlags, nodeRoundCapPorts } from "./node-cap-ports.ts";
import { Defer } from "./report-text.ts";
import { runReviewRoundBrief } from "./review-round-brief.ts";
import {
  isReviewRoundForgeStateRefusal,
  runReviewRoundForgeStateRefusal,
} from "./review-round-forge-state.ts";
import { runReviewRound } from "./review-round.ts";
import { reviewsLockBudget, ReviewsLockTimeoutError } from "./reviews-lock.ts";
import { admitRound } from "./round-admission.ts";
import type { ScopeCommandContext, ScopeCommandResult } from "./scope-cli.ts";

/** Runs `review-round` over real P4c/P5 Node ports, deferring unported routes silently. */
export function runReviewRoundCommand(
  argv: readonly string[],
  ctx: Pick<ScopeCommandContext, "cwd" | "env" | "home">,
): ScopeCommandResult & { lockWaitMs?: number; lockTimedOut?: true } {
  if (isReviewRoundForgeStateRefusal(argv)) return runReviewRoundForgeStateRefusal(ctx);
  const parsed = parseReviewRound(["review-round", ...argv], {
    cwd: ctx.cwd,
    home: ctx.home ?? ctx.env.HOME,
  });
  if (parsed.status !== "ok") return parsed;
  const [out, err] = [[] as string[], [] as string[]];
  const lockBudget = reviewsLockBudget(ctx.env);
  const waited = () => (lockBudget.lockWaitMs > 0 ? { lockWaitMs: lockBudget.lockWaitMs } : {});
  try {
    if (parsed.namespace.brief === true) return runReviewRoundBrief(parsed.namespace, ctx);
    deferCapFlags(parsed.namespace);
    let admission;
    try {
      admission = admitRound(parsed.namespace, ctx.cwd, ctx.env);
    } catch (error) {
      if (deferralReason(error) !== undefined) throw error;
      return { status: "defer", reason: "unsupported review inputs" };
    }
    const ports = nodeRoundCapPorts(parsed.namespace, {
      admission,
      lockBudget,
      env: ctx.env,
      cwd: ctx.cwd,
      print: (l) => void out.push(l),
      warn: (l) => void err.push(l),
    });
    const exitCode = runReviewRound(parsed.namespace, ports);
    return {
      status: "handled",
      ...waited(),
      exitCode,
      stdout: out.map((l) => `${l}\n`).join(""),
      stderr: err.map((l) => `${l}\n`).join(""),
    };
  } catch (error) {
    if (error instanceof ReviewsLockTimeoutError)
      return {
        status: "handled",
        exitCode: 1,
        stdout: `action: ${error.message}; check active orch processes and rerun review-round\n`,
        stderr: "",
        lockTimedOut: true,
        ...waited(),
      };
    const why = error instanceof Defer ? error.message : deferralReason(error);
    if (why !== undefined) return { status: "defer", reason: why, ...waited() };
    throw error;
  }
}
