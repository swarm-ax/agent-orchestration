// Slice B7a P8 public entrypoint: land-check compositor and revalidation (Part of #617).
export * from "./compositor.ts";
export * from "./compositor-report.ts";
export { capLandingRecovery, checkCap } from "./cap-landing.ts";
export { planDiscovery } from "./plan-discovery.ts";

import { landCheckCmd as dispatch, type CompositorPorts } from "./compositor.ts";
import { LandingInvariant } from "./forge/errors.ts";

type Args = Record<string, unknown>;

/** Catch after unwinding plan and one-call buffers, before the router can replay a forge call. */
export function landCheckCmd<E, A>(
  a: Args,
  ports: CompositorPorts<E, A>,
  discover?: (a: Args) => number,
): number {
  try {
    return dispatch(a, ports, discover);
  } catch (error) {
    if (!(error instanceof LandingInvariant)) throw error;
    for (const line of error.lines()) ports.out(line);
    return 1;
  }
}
