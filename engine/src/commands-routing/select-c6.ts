import { evaluateC6Guard, type CrossFamilyC6Context } from "../host/discovery-c6.ts";
import { canonicalProviderResolver, transitionAdmission } from "../host/discovery-guard.ts";
import { cooled } from "./history.ts";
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
  const assets = cooled(host.assets, host.rows, host.resolve, host.now);
  const held = evaluateC6Guard({
    c6,
    assets,
    catalog: host.catalog,
    resolve: host.resolve,
    now: host.now,
    implementer: call.implementer,
    complexity: call.complexity,
    risk: call.risk,
    offeredPairs: call.available,
    canonicalProvider: canonicalProviderResolver(assets, c6.harness),
  });
  if (held !== undefined) transitionAdmission("pending", "hold_cross_family_omission");
  return held;
}
