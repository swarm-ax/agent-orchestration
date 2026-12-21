import { resolve } from "node:path";

export type ServiceFacts = {
  readonly service: string;
  readonly ownerWorktree: string | null;
  readonly pid: number | null;
  readonly alive: boolean;
  /** The service runs code that no longer matches its checkout. */
  readonly stale?: boolean;
};

type DoctorAction = "reuse" | "stop-with-runtime" | "ask-user";

export type DoctorEntry = {
  readonly service: string;
  readonly ownerWorktree: string | null;
  readonly pid: number | null;
  readonly reusable: boolean;
  readonly recommendedAction: DoctorAction;
};

function classify(facts: ServiceFacts, caller: string | undefined): DoctorAction {
  if (facts.ownerWorktree === null) return "ask-user";
  // Only the owning worktree may stop a service; a foreign owner always needs the user.
  const ours = caller === undefined || resolve(facts.ownerWorktree) === resolve(caller);
  if (!ours) return "ask-user";
  return facts.alive && facts.stale !== true ? "reuse" : "stop-with-runtime";
}

/** Pure ownership snapshot: reads nothing, changes nothing. Entries sort by service name. */
export function ownershipSnapshot(
  facts: readonly ServiceFacts[],
  callerWorktree?: string,
): DoctorEntry[] {
  return facts
    .map((fact): DoctorEntry => {
      const action = classify(fact, callerWorktree);
      return {
        service: fact.service,
        ownerWorktree: fact.ownerWorktree,
        pid: fact.pid,
        reusable: action === "reuse",
        recommendedAction: action,
      };
    })
    .toSorted((a, b) => (a.service < b.service ? -1 : a.service > b.service ? 1 : 0));
}
