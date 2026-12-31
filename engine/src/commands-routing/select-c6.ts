import { hasDroppedGitStateEnv } from "../core/entry.ts";
import { uncertainC6, evaluateC6Guard, type CrossFamilyC6Context } from "../host/discovery-c6.ts";
import { transitionAdmission } from "../host/discovery-guard.ts";
import { cooled } from "./history.ts";
import { viewed } from "./reviewer-view.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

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
  env: RoutingEnv["env"],
): string[] | undefined {
  // Identity probes inherit Git overrides that selection cannot reproduce. Defer before C6.
  if (hasDroppedGitStateEnv(env)) deferNow("GIT_* variables need Python");
  // Python has no C6. Even a failure preparing the provider view must block dispatch.
  let held: string[] | undefined;
  try {
    held = check(c6, host, call);
  } catch {
    held = uncertainC6("discovery providers");
  }
  if (held !== undefined) transitionAdmission("pending", "hold_cross_family_omission");
  return held;
}

function check(c6: CrossFamilyC6Context, host: SelectHost, call: Call): string[] | undefined {
  const { assets: given, poolId, rows } = viewed(host.assets, host.rows);
  const assets = cooled(given, rows, host.resolve, host.now);
  return evaluateC6Guard({
    c6,
    assets,
    catalog: host.catalog,
    resolve: host.resolve,
    now: host.now,
    implementer: call.implementer,
    complexity: call.complexity,
    risk: call.risk,
    offeredPairs: call.available,
    canonicalProvider: (id) => poolId(id.trim()),
  });
}
