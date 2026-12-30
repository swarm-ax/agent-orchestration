import { refuse } from "../../commands-retro/types.ts";
import { REVIEW_OPTION_CHECKS } from "../review/round-options.ts";
import { typed } from "../review/round-policy.ts";

/** Admit auto-activating exclusions only when the complete trusted field can be validated. */
export function checkExclusionPolicy(raw: string, validGlobs: (value: unknown) => boolean): void {
  const options = typed("Review-options", raw)?.[0];
  if (
    options === undefined ||
    [...options].some(([key, value]) => {
      if (key === "auto_activating_exclude") return false;
      if (key === "hygiene_paths") return !validGlobs(value);
      return REVIEW_OPTION_CHECKS[key]?.(value) !== true;
    })
  )
    refuse(
      "hold landing and correct the trusted Review-options policy before retrying",
      "invalid Review-options alongside auto_activating_exclude",
    );
}
