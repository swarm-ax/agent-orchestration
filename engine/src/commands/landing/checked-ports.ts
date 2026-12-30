import type { CompositorPorts } from "./compositor.ts";
import { LandingInvariant } from "./forge/errors.ts";

function checked<T>(emit: (line: string) => void, work: () => T): T | number {
  try {
    return work();
  } catch (error) {
    if (!(error instanceof LandingInvariant)) throw error;
    for (const line of error.lines()) emit(line);
    return 1;
  }
}
/** Stop at the numeric command boundary. A handler exception escaping to the router
 * would replay the command, including any earlier forge calls. */
export function checkedPorts<E, A>(p: CompositorPorts<E, A>): CompositorPorts<E, A> {
  return {
    ...p,
    queueStatus: (a) => checked(p.out, () => p.queueStatus(a)),
    landingInputs: (a, emit = p.out) => checked(emit, () => p.landingInputs(a, emit)),
    landingPolicy: (a, pre, emit = p.out) => checked(emit, () => p.landingPolicy(a, pre, emit)),
    reviewEvidence: (c, r, emit) => checked(emit, () => p.reviewEvidence(c, r, emit)),
    reviewApproval: (c, ev, r, emit) => checked(emit, () => p.reviewApproval(c, ev, r, emit)),
    confirmObservedStatus: (c, app, emit) =>
      checked(emit, () => p.confirmObservedStatus(c, app, emit)),
    approvedLanding: (c, ev, app, cap, emit) =>
      checked(emit, () => p.approvedLanding(c, ev, app, cap, emit)),
  };
}
