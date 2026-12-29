import { refuse } from "../../commands-ledger/types.ts";
import { deferNow, guarded, type CommandResult } from "../shared/result.ts";
import { stampOf, type LedgerMutationEnv } from "./common.ts";
import { logFriction, logRevert } from "./friction.ts";
import { logAttempt } from "./log-attempt.ts";
import { refForm, safeRef } from "./log-item.ts";
import { logCheckout } from "./log-repo.ts";
import { count } from "./log-row.ts";
import { applySurfaceRule, SURFACE_RULES } from "./log-rungs.ts";
import { parseLog, text, type Flags, type Spec } from "./log-text.ts";

export type { LedgerMutationEnv } from "./common.ts";

const SURFACES = ["subagent", "conversation"];
const LOG_VALUED: Readonly<Record<string, readonly string[] | null>> = {
  "--event": ["select", "complete", "friction", "revert"],
  "--pr-head": null,
  "--revert-sha": null,
  "--ref": null,
  "--note": null,
  "--category": null,
  "--severity": null,
  "--issue": null,
  "--repo": null,
  "--repo-dir": null,
  "--complexity": ["trivial", "standard", "hard", "frontier"],
  "--risk": ["low", "medium", "high"],
  "--provider": null,
  "--model": null,
  "--effort": null,
  "--reviewer": null,
  "--outcome": ["ok", "rework", "failed", "quota", "stall", "incomplete", "blocked-design"],
  "--findings": null,
  "--unflagged": null,
  "--role": ["implementer", "reviewer", "orchestrator"],
  "--surface": SURFACES,
  "--failure-class": ["quota", "rate-limit", "infra", "refusal", "context-cap", "tool", "unknown"],
  "--failure-stage": ["dispatch", "delegate"],
  "--now": null,
  "--run-id": null,
  "--rubric": null,
  "--service-tier": null,
  "--effective": null,
  "--requested": null,
  "--surface-rule": SURFACE_RULES,
  "--ledger": null,
  "--catalog": null,
  "--component": null,
};
const LOG_SWITCHES: readonly string[] = [
  "--ui",
  "--provisional",
  "--unlinked",
  "--handback",
  "--full",
];
const LOG: Spec = {
  command: "log",
  valued: LOG_VALUED,
  switches: LOG_SWITCHES,
  lastWins: [...Object.keys(LOG_VALUED), ...LOG_SWITCHES],
  exclusive: [["--issue", "--unlinked"]],
  required: [],
};
function checkEventFlags(flags: Flags, env: LedgerMutationEnv, event: string): void {
  let action: string | undefined;
  if (event !== "revert" && (flags.has("--pr-head") || flags.has("--revert-sha")))
    deferNow("revert flag on an attempt");
  if (event !== "friction") {
    if (flags.has("--issue") || flags.has("--unlinked"))
      action = "use --issue or --unlinked with log --event friction";
    else if (flags.has("--component")) action = "use --component with log --event friction";
  }
  if (action !== undefined) {
    stampOf(flags, env);
    refuse(action);
  }
}

/** Append an attempt or note to the ledger. A failed completion with a stage appends its signal in the same write. */
export function runLogMutation(argv: readonly string[], env: LedgerMutationEnv): CommandResult {
  return guarded(() => {
    // argparse rejects a bad integer on every occurrence before Python looks at the checkout.
    const flags = parseLog(LOG, argv, env.env, (name, value) => {
      if (name === "--findings" || name === "--unflagged") count(value);
    });
    const outcome = text(flags, "--outcome");
    const event = text(flags, "--event") || (outcome === "" ? "select" : "complete");
    if (flags.has("--failure-stage") && (event !== "complete" || outcome !== "failed"))
      deferNow("flag needs argparse");
    checkEventFlags(flags, env, event);
    const checked = logCheckout(text(flags, "--repo-dir"), env);
    const ref = text(flags, "--ref");
    if (
      flags.has("--full") &&
      (!["select", "complete"].includes(event) ||
        (ref !== "" && (!safeRef(ref) || !flags.has("--repo"))))
    )
      deferNow("full attempt details need Python");
    if (event === "friction") return logFriction(flags, env, checked, refForm(flags, event, ref));
    if (checked === undefined) {
      stampOf(flags, env);
      return refuse("pass an existing checkout with --repo-dir");
    }
    if (
      flags.has("--handback") &&
      (event !== "complete" || text(flags, "--role") !== "orchestrator" || !ref || !outcome)
    ) {
      deferNow("handback validation order");
    }
    const forge = refForm(flags, event, ref);
    if (event === "revert") return logRevert(flags, env, checked, forge);
    const attempt = applySurfaceRule(flags, env, event);
    return logAttempt(attempt, env, checked, event, ref, forge);
  });
}
