import { refuse } from "../../commands-ledger/types.ts";
import { deferNow, guarded, type CommandResult } from "../shared/result.ts";
import { logStamp, type LedgerMutationEnv } from "./common.ts";
import { logFriction, logRevert } from "./friction.ts";
import { logAttempt } from "./log-attempt.ts";
import { forgeRef, refForm, safeRef } from "./log-item.ts";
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
  "--assets": null,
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
  const revertFlag = flags.has("--pr-head") || flags.has("--revert-sha");
  if (event === "friction") {
    if (flags.has("--failure-stage")) action = "use --failure-stage with log --outcome failed";
    else if (revertFlag) action = "use --pr-head and --revert-sha with log --event revert";
  } else if (event !== "revert" && revertFlag) {
    deferNow("revert flag on an attempt");
  }
  if (event !== "friction") {
    if (flags.has("--issue") || flags.has("--unlinked"))
      action = "use --issue or --unlinked with log --event friction";
    else if (flags.has("--component")) action = "use --component with log --event friction";
  }
  if (action !== undefined) {
    logStamp(flags, env);
    refuse(action);
  }
}

/** `env` with the assets file `--assets` names; Python opens it as given: no `~` expansion. */
function withAssets(flags: Flags, env: LedgerMutationEnv): LedgerMutationEnv {
  const assets = text(flags, "--assets");
  if (assets.startsWith("~")) deferNow("assets path needs Python");
  return assets === "" ? env : { ...env, assetsPath: assets };
}

/** A `--full` call defers unless it is a plain attempt or a forge completion verified later. */
function checkFull(flags: Flags, event: string, ref: string): void {
  if (!flags.has("--full")) return;
  const fullForge = event === "complete" && forgeRef(ref) !== undefined;
  if (
    !["select", "complete"].includes(event) ||
    (ref !== "" && !fullForge && (!safeRef(ref) || !flags.has("--repo")))
  )
    deferNow("full attempt details need Python");
}

/** Append an attempt or note to the ledger. A failed completion with a stage appends its signal in the same write. */
export function runLogMutation(argv: readonly string[], input: LedgerMutationEnv): CommandResult {
  return guarded(() => {
    // argparse rejects a bad integer on every occurrence before Python looks at the checkout.
    const flags = parseLog(LOG, argv, input.env, (name, value) => {
      if (name === "--findings" || name === "--unflagged") count(value);
    });
    const env = withAssets(flags, input);
    const outcome = text(flags, "--outcome");
    const event = text(flags, "--event") || (outcome === "" ? "select" : "complete");
    if (
      event !== "friction" &&
      flags.has("--failure-stage") &&
      (event !== "complete" || outcome !== "failed")
    )
      deferNow("flag needs argparse");
    checkEventFlags(flags, env, event);
    const checked = logCheckout(text(flags, "--repo-dir"), env);
    const ref = text(flags, "--ref");
    checkFull(flags, event, ref);
    if (event === "friction") return logFriction(flags, env, checked, refForm(flags, event, ref));
    if (checked === undefined) {
      logStamp(flags, env);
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
