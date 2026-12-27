import { explicitCrossFamily, sameFamilyAllowed } from "../commands/review/cap-update.ts";
import { reviewOptions } from "../commands/review/round-options.ts";
import * as models from "../reviewer-selection/entry.ts";
import { stageOf } from "./reviewer-identity.ts";
import type { ReviewerCall } from "./reviewer-select.ts";
import { viewed } from "./reviewer-view.ts";
import { selectCorrection } from "./select-correction.ts";
import type { SelectHost } from "./select-host.ts";
import { readTarget } from "./select-target.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

function independent(
  call: ReviewerCall,
  range: NonNullable<ReviewerCall["range"]>,
  host: SelectHost,
  options: ReturnType<typeof reviewOptions>,
  target: ReturnType<typeof readTarget>["target"],
) {
  const { catalog, now } = host;
  const { assets, shared, poolId } = viewed(host.assets, host.rows);
  const discovery = (call.discovery ?? call.available).map(shared);
  const author =
    models.resolveImplementer(catalog, call.implementer) ?? deferNow("unknown implementer");
  const floor = models.authorFloor(catalog, assets, call.implementer, call.risk, call.complexity);
  const exposed = models.families(models.exposedModels(catalog, assets, discovery));
  const usable = models.families(
    models.usableModels(catalog, assets, discovery, now, floor, poolId),
  );
  const same = sameFamilyAllowed(
    options.cross_family_high_risk,
    options,
    explicitCrossFamily(target.policy),
    exposed,
    models.family(author),
    usable,
  );
  range.families = [...exposed].sort();
  range.usable = [...usable].sort();
  const available = call.available.filter((pair) => {
    const [model] = models.exposedModels(catalog, assets, [shared(pair)]) ?? [];
    if (!model) return true;
    const stage = stageOf(author, model);
    return stage !== undefined && (stage === 1 || same);
  });
  if (!available.length) deferNow("target needs an independent reviewer");
  return { ...call, available };
}

export function prepareRange(
  call: ReviewerCall,
  host: SelectHost,
  root: string,
  env: RoutingEnv,
): {
  call: ReviewerCall;
  lines: string[];
  correction?: ReturnType<typeof selectCorrection>;
  filter: () => ReviewerCall;
} {
  if (!call.range) return { call, lines: [], filter: (): ReviewerCall => call };
  const range = { ...call.range };
  const { target, matched, lines } = readTarget(call, range, host, root, env);
  const policy = target.fresh ? target.policy : {};
  const review = policy["Review-options"];
  if (review !== null && typeof review === "object" && Object.hasOwn(review, "by_harness"))
    deferNow("scoped target review options");
  const options = reviewOptions({ map: host.assets, text: "" }, policy);
  const correction = selectCorrection(range, target, host, env);
  const promoted = { ...call, range, risk: matched ? "high" : call.risk };
  return {
    call: promoted,
    lines,
    correction,
    filter: (): ReviewerCall =>
      matched && target.fresh ? independent(promoted, range, host, options, target) : promoted,
  };
}
