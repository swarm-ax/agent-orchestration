// What land-check knows before its policy: `_landing_inputs` after the flag holds (cases L1.5-L1.15).
// The forge range read (B6) and the target facts (X2) are ports; Python's namespace mutations
// (target, adapter, base, head, risk) come back in `LandingInputs.a`.
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { correctionEnabled } from "../review/outcome.ts";
import {
  given,
  landCheckCommand,
  named,
  optStr,
  usesLandingForge,
  type LandArgs,
} from "./command.ts";
import { PendingRequiredChecks } from "./forge/errors.ts";
import { scopedLegacyRefs } from "./legacy-item-refs.ts";
import type { JsonObject, PreflightFacts, Prepared, ReadJson, Target } from "./ports.ts";
import { prepareLanding } from "./preflight-args.ts";
import { HOLD, hold, LandingError, LandingTimeout } from "./stop.ts";
import type { LandingStop } from "./stop.ts";

export type PreflightInput = {
  /** The namespace after L1.1-L1.4; it is also the replay Python copied first. */
  readonly a: LandArgs;
  readonly repoDir: string;
  readonly ledgerRealpath: string;
  /** The asset view. */
  readonly assets: YamlMap;
  readonly readJson: ReadJson;
  readonly emit: (line: string) => void;
  readonly facts: PreflightFacts;
};

export type LandingInputs = {
  readonly a: LandArgs;
  readonly replay: LandArgs;
  readonly prepared: Prepared | null;
  /** `prepared.saved`: the receipt `--receipt` named. */
  readonly saved: JsonObject | null;
  readonly receiptMode: boolean;
  readonly localTip: string | null;
  readonly targetTip: string | null;
  readonly localRemote: string | null;
  readonly loaded: {
    readonly parsed: JsonObject;
    readonly invalid: boolean;
    readonly identity: JsonObject;
  };
  /** `a._review_target` and `a._missing_pr_head`. */
  readonly target: Target;
  readonly missingPrHead: boolean;
};

/** ValueErrors that stop without a gate record (L1.6). */
const UNRECORDED = [
  "use the same canonical forge item",
  "make the forge adapter return a canonical repo",
  "unsupported nonnumeric target",
];

/** `orch_review_policy.cap_target_options` (L1.10-L1.10b). */
export function capTargetOptions(
  assets: YamlMap,
  target: Target,
  reviewOptions: (policy: JsonObject) => JsonObject,
): JsonObject {
  const configured = preference(assets, "review.post_cap_fix_review");
  const value = configured === undefined ? "never" : configured;
  if (value !== "never" && value !== "once")
    throw new LandingError("set preferences.review.post_cap_fix_review to never or once");
  if (target.error.includes("post_cap_fix_review")) throw new LandingError(target.error);
  const reviewable = target.fresh && target.error === "" && target.rangeError === "";
  return reviewOptions(reviewable ? target.policy : target.capPolicy);
}

/** L1.9-L1.9b: the skill version hold; the checkout is consulted only without a target tip. */
function skillHold(input: PreflightInput, target: Target): LandingStop | undefined {
  let found = target.skillHold ?? "";
  if (found === "" && (target.tip ?? "") === "") {
    const compatibility = input.facts.checkoutCompatibility();
    for (const message of compatibility.warnings) input.emit(`warning: ${message}`);
    found = compatibility.hold ?? "";
  }
  if (found === "") return undefined;
  for (const warning of target.warnings) input.emit(`warning: ${warning}`);
  return hold("skill-version", HOLD + found, false);
}

/** L1.10-L1.13: the post-cap correction, the inferred base and X2's admission. */
function admitted(
  input: PreflightInput,
  a: LandArgs,
  target: Target,
  missingPrHead: boolean,
): LandingStop | undefined {
  if (usesLandingForge(input.a) && scopedLegacyRefs(input.assets))
    return hold(
      "association-scope",
      HOLD + "put preferences.review.legacy_item_refs in base assets.yaml",
    );
  let options: JsonObject;
  try {
    options = capTargetOptions(input.assets, target, (policy) => input.facts.reviewOptions(policy));
  } catch (error) {
    if (!(error instanceof LandingError)) throw error;
    return hold("review-cap", error.message);
  }
  if ((target.kind === "head" || missingPrHead) && correctionEnabled(options)) {
    const retry = landCheckCommand(input.a, ["--repo", input.repoDir], ["repo", "base", "head"]);
    return hold(
      "review-cap",
      `${HOLD}run ${retry} --head "$PR_HEAD" with the current PR SHA`,
      false,
    );
  }
  const infer = !usesLandingForge(input.a) && optStr(input.a, "base") === undefined;
  if (infer && (target.tip ?? "") !== "" && (target.base ?? "") === "")
    throw new LandingError(
      "pass --base and a checkout containing the head and a unique merge base",
    );
  return input.facts.target.admit(a, target, input.a);
}

type Prepare = {
  readonly a: LandArgs;
  readonly prepared: Prepared | null;
  readonly saved: JsonObject | null;
};

/** L1.5-L1.5a: in receipt mode, the merged-receipt reconcile, then `_prepare_landing`. */
function prepare(input: PreflightInput): Prepare | LandingStop {
  const { a, facts } = input;
  if (!usesLandingForge(a)) return { a, prepared: null, saved: null };
  const merged = given(a, "receipt") && given(a, "target") && a["adapter"] === "github";
  if (merged && a["operation"] === "merge" && !given(a, "forge_state")) {
    const reconciled = facts.reconcileMergedReceipt(a);
    if (reconciled !== null) return reconciled;
  }
  const done = prepareLanding({ ...input });
  facts.reportForgeCi(done.prepared.state);
  return done;
}

function inputs(input: PreflightInput): LandingInputs | LandingStop {
  const { facts, emit } = input;
  const replay = { ...input.a };
  const receiptMode = usesLandingForge(replay);
  const infer = !receiptMode && optStr(replay, "base") === undefined;
  const done = prepare(input);
  if ("rc" in done) return done;
  const { prepared, saved } = done;
  let { a } = done;
  const target = facts.target.gather(a, prepared?.state ?? null);
  if (target.timedOut) throw new LandingTimeout("wait-checks budget expired");
  const missingPrHead = !named(a, "head") && prepared === null;
  const held = skillHold(input, target) ?? admitted(input, a, target, missingPrHead);
  if (held !== undefined) return held;
  for (const warning of target.warnings) emit(`warning: ${warning}`);
  if (target.error !== "") a = { ...a, risk: "high" };
  if (infer) a = { ...a, base: target.base, head: target.head };
  const localTip = infer ? target.tip : null;
  const identity = facts.identityPolicy(prepared === null ? localTip : prepared.state.base);
  return {
    a,
    replay,
    prepared,
    saved,
    receiptMode,
    localTip,
    targetTip: target.tip,
    localRemote: prepared === null ? target.remote : null,
    loaded: { parsed: target.policy, invalid: target.error !== "", identity },
    target,
    missingPrHead,
  };
}

/** `_landing_inputs` after L1.4: the inputs, or the hold that ends the landing. */
export function landingInputs(input: PreflightInput): LandingInputs | LandingStop {
  try {
    return inputs(input);
  } catch (error) {
    if (error instanceof PendingRequiredChecks) {
      const held = hold("checks-pending", HOLD + error.message);
      return error.recovery === undefined
        ? held
        : Object.assign({}, held, { recovery: error.recovery });
    }
    if (error instanceof LandingTimeout)
      return hold("checks-pending", HOLD + "wait-checks budget expired");
    if (!(error instanceof LandingError)) throw error;
    const quiet = UNRECORDED.some((prefix) => error.message.startsWith(prefix));
    const held = hold("preflight", HOLD + error.message, !quiet);
    return error.recovery === undefined
      ? held
      : Object.assign({}, held, { recovery: error.recovery });
  }
}
