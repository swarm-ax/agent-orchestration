import { deferNow, refuseInput } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";

const splitMarkers = [".split", ".order", ".usage.jsonl"];

export function checkProbeLayout(path: string, layout: unknown, policy: "defer" | "refuse"): void {
  if (layout !== undefined && typeof layout !== "string") deferNow("quota ledger layout");
  if (layout !== "split") return;
  if (policy === "defer") deferNow("split or ordered ledger");
  refuseInput(
    "split or ordered quota history is unsupported",
    `stop writers, back up the ledger, set preferences.ledger.layout to single and move ${splitMarkers.map((suffix) => path + suffix).join(", ")} (if present) aside together before rerunning probe`,
  );
}

export function checkProbeMarkers(
  path: string,
  policy: "defer" | "refuse",
  suffixes?: readonly string[],
): void {
  if (
    splitMarkers.some((suffix) => (suffixes ? suffixes.includes(suffix) : !isAbsent(path + suffix)))
  )
    checkProbeLayout(path, "split", policy);
}
