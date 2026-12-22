// Whether an approved landing goes through the merge queue (`queue_enabled`, cases L4.5-L4.12).
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { given, landCheckCommand, oneCall, optStr } from "./command.ts";
import type { LandArgs } from "./command.ts";
import type { LandingAdapter, Prepared } from "./ports.ts";
import type { PolicyFields } from "./signal.ts";
import { LandingError } from "./stop.ts";

export type QueueInput = {
  readonly a: LandArgs;
  readonly replay: LandArgs;
  readonly assets: YamlMap;
  readonly policy: PolicyFields;
  readonly prepared: Prepared | null;
  readonly adapter: LandingAdapter | null;
  readonly emit: (line: string) => void;
};

/** Python `str()` of an argparse value: a string, a flag or `None`. */
function pyStr(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "True" : "False";
  return value === undefined || value === null ? "None" : JSON.stringify(value);
}

/** `_detected_queue`: the forge range's flag, or the GitHub adapter's live answer (once per call). */
function detected(input: QueueInput): boolean {
  const { a, prepared } = input;
  if (prepared === null) return false;
  if (a["adapter"] !== "github") return prepared.state.merge_queue === true;
  const adapter = input.adapter as LandingAdapter;
  const branch = prepared.state.base_ref;
  const found = adapter.queue(prepared.item, branch);
  if (found === null) {
    if (oneCall(a))
      throw new LandingError(
        "verify GitHub queue availability before landing",
        adapter.queueRecovery(prepared.item, branch),
      );
    const receipt = given(a, "write_receipt") ? a["write_receipt"] : a["receipt"];
    const retry = landCheckCommand(
      input.replay,
      ["--write-receipt", pyStr(receipt)],
      ["write_receipt", "receipt", "operation"],
    );
    input.emit(`warning: GitHub queue detection unavailable. Retry detection with ${retry}`);
  }
  return found === true;
}

/** `queue_enabled`; throws `LandingError` with the hold text (`merge-queue`). */
export function queueEnabled(input: QueueInput): boolean {
  const { a } = input;
  const configured = preference(input.assets, "landing.merge_queue");
  const mode = configured === undefined ? "auto" : configured;
  if (mode !== "auto" && mode !== "off" && mode !== "required")
    throw new LandingError(
      "set preferences.landing.merge_queue to auto, off or required in assets.yaml",
    );
  const declared = input.policy["Merge-queue"];
  let enabled: boolean;
  if (declared !== undefined && declared !== null) {
    enabled = declared === "on";
    if (enabled && a["adapter"] === "github" && input.prepared !== null && !detected(input))
      throw new LandingError(
        "verify the GitHub queue for the target branch and retry " + landCheckCommand(input.replay),
      );
  } else {
    enabled = mode !== "off" && detected(input);
    if (mode === "required" && !enabled)
      throw new LandingError(
        "confirm the queue with --adapter and --target or set preferences.landing.merge_queue to auto",
      );
  }
  if (
    optStr(a, "operation") === "queue" &&
    !enabled &&
    (a["adapter"] === "github" || mode === "off")
  )
    throw new LandingError(
      "queue disabled or unavailable; rerun land-check with --operation merge",
    );
  return enabled;
}
