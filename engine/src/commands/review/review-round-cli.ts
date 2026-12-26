// #617 B7a P10a: CLI adapter for `orch.py review-round` wired through Slice B (under `ts` only).
import { parseReviewRound } from "../shared/namespace.ts";
import { deferralReason } from "../shared/result.ts";
import { MalformedRowError } from "./ledger-read.ts";
import { deferCapFlags, nodeRoundCapPorts } from "./node-cap-ports.ts";
import { Defer } from "./report-text.ts";
import { inspectsTarget, runReviewRound } from "./review-round.ts";
import { admitRound } from "./round-admission.ts";
import type { ScopeCommandContext, ScopeCommandResult } from "./scope-cli.ts";

/** Runs `review-round` over real P4c/P5 Node ports, deferring unported routes silently. */
export function runReviewRoundCommand(
  argv: readonly string[],
  ctx: Pick<ScopeCommandContext, "cwd" | "env" | "home">,
): ScopeCommandResult {
  const parsed = parseReviewRound(["review-round", ...argv], {
    cwd: ctx.cwd,
    home: ctx.home ?? ctx.env.HOME,
  });
  if (parsed.status !== "ok") return parsed;
  const [out, err] = [[] as string[], [] as string[]];
  try {
    deferCapFlags(parsed.namespace);
    let admission;
    try {
      admission = admitRound(parsed.namespace, ctx.cwd, ctx.env);
    } catch (error) {
      if (error instanceof MalformedRowError && inspectsTarget(parsed.namespace))
        return { status: "defer", reason: "malformed review ledger" };
      if (error instanceof MalformedRowError || deferralReason(error) !== undefined) throw error;
      return { status: "defer", reason: "unsupported review inputs" };
    }
    const ports = nodeRoundCapPorts(parsed.namespace, {
      admission,
      env: ctx.env,
      cwd: ctx.cwd,
      print: (l) => void out.push(l),
      warn: (l) => void err.push(l),
    });
    const exitCode = runReviewRound(parsed.namespace, ports);
    return {
      status: "handled",
      exitCode,
      stdout: out.map((l) => `${l}\n`).join(""),
      stderr: err.map((l) => `${l}\n`).join(""),
    };
  } catch (error) {
    if (error instanceof MalformedRowError)
      return {
        status: "handled",
        exitCode: 3,
        stdout: `action: hold review; ${error.message}\n`,
        stderr: "",
      };
    const why = error instanceof Defer ? error.message : deferralReason(error);
    if (why !== undefined) return { status: "defer", reason: why };
    throw error;
  }
}
