import { evaluateC6Guard, type CrossFamilyC6Context } from "../host/discovery-c6.ts";
import { canonicalProviderResolver, transitionAdmission } from "../host/discovery-guard.ts";
import { cooled } from "./history.ts";
import { viewed } from "./reviewer-view.ts";
import type { SelectHost } from "./select-host.ts";

type Call = {
  implementer: string;
  complexity: string;
  risk: string;
  available: readonly string[];
};

export function reviewerItemC6(
  c6: CrossFamilyC6Context,
  host: SelectHost,
  call: Call,
): string[] | undefined {
  let held: string[] | undefined;
  try {
    const { assets: given, rows } = viewed(host.assets, host.rows);
    const assets = cooled(given, rows, host.resolve, host.now);
    held = evaluateC6Guard({
      c6,
      assets,
      catalog: host.catalog,
      resolve: host.resolve,
      now: host.now,
      implementer: call.implementer,
      complexity: call.complexity,
      risk: call.risk,
      offeredPairs: call.available,
      canonicalProvider: canonicalProviderResolver(host.assets, c6.harness),
    });
  } catch {
    return undefined;
  }
  if (held !== undefined) transitionAdmission("pending", "hold_cross_family_omission");
  return held;
}
