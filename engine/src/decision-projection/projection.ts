import { currentObservation, projectEvidence } from "./evidence.ts";
import { compareText, observationKey, present } from "./identity.ts";
import type { Action, Item, ObligationStatus, Snapshot } from "./model.ts";
import { projectActions, type ItemStatus } from "./routing.ts";

type ItemView = {
  readonly item: string;
  readonly status: ItemStatus;
  readonly reason: string;
};

type ClosurePrecondition = {
  readonly plan: string;
  readonly revision: string;
  readonly obligations: string;
  readonly observation: string;
};

type Projection = {
  readonly obligations: readonly ObligationStatus[];
  readonly items: readonly ItemView[];
  readonly actions: readonly Action[];
  readonly handoff: {
    readonly pending: readonly ItemView[];
    readonly unresolved: readonly ObligationStatus[];
    readonly next: Action | null;
    readonly questions: readonly Action[];
  };
  readonly closure: ClosurePrecondition | null;
};

function resolved(obligation: ObligationStatus): boolean {
  return obligation.evidence === "verified" || obligation.evidence === "abandoned";
}

function localStatus(item: Item, obligations: readonly ObligationStatus[]): ItemView {
  const own = obligations.filter((obligation) => obligation.item === item.id);
  const required = own.filter((obligation) => obligation.relation === "required");
  const base = { item: item.id };
  if (item.state === "paused" || item.state === "active" || item.state === "queued") {
    return { ...base, status: "waiting", reason: item.state };
  }
  if (
    own.some((entry) => entry.relation === "ambiguous") ||
    required.length === 0 ||
    own.some(
      (entry) =>
        entry.relation !== "informational" && !resolved(entry) && entry.evidence !== "open",
    )
  ) {
    return { ...base, status: "reconcile", reason: "obligation_evidence" };
  }
  if (own.some((entry) => entry.relation === "dependency" && !resolved(entry))) {
    return { ...base, status: "waiting", reason: "open_dependency" };
  }
  return required.every(resolved)
    ? { ...base, status: "verified", reason: "verified_obligations" }
    : { ...base, status: "open", reason: "open_obligation" };
}

function dependencyStatus(
  item: Item,
  items: ReadonlyMap<string, Item>,
  local: ReadonlyMap<string, ItemView>,
  path: Set<string>,
  checked: Map<string, ItemView>,
): ItemView {
  const known = checked.get(item.id);
  if (known) return known;
  const view = local.get(item.id);
  const invalid: ItemView = {
    item: item.id,
    status: "reconcile",
    reason: "invalid_dependency_graph",
  };
  if (!view || path.has(item.id)) return invalid;
  if (view.status === "waiting" && item.state === "paused") return view;
  path.add(item.id);
  let evaluation = view;
  for (const id of item.after ?? []) {
    const dependency = items.get(id);
    if (!dependency) {
      evaluation = invalid;
      break;
    }
    const result = dependencyStatus(dependency, items, local, path, checked);
    if (result.status === "reconcile") {
      evaluation = invalid;
      break;
    }
    if (result.status !== "verified") {
      evaluation = { item: item.id, status: "waiting", reason: "open_dependency" };
    }
  }
  path.delete(item.id);
  checked.set(item.id, evaluation);
  return evaluation;
}

function projectItems(snapshot: Snapshot, obligations: readonly ObligationStatus[]): ItemView[] {
  const ordered = [...snapshot.items].sort((a, b) => compareText(a.id, b.id));
  const items = new Map(ordered.map((item) => [item.id, item]));
  if (
    items.size !== ordered.length ||
    ordered.some((item) => !present(item.id)) ||
    ![snapshot.plan, snapshot.revision, snapshot.policyVersion].every(present)
  ) {
    return ordered.map((item) => ({ item: item.id, status: "reconcile", reason: "invalid_plan" }));
  }
  const local = new Map(ordered.map((item) => [item.id, localStatus(item, obligations)]));
  const checked = new Map<string, ItemView>();
  const path = new Set<string>();
  return ordered.map((item) => dependencyStatus(item, items, local, path, checked));
}

function closureStamp(
  snapshot: Snapshot,
  obligations: readonly ObligationStatus[],
): ClosurePrecondition {
  const observation = snapshot.observation;
  return {
    plan: snapshot.plan,
    revision: snapshot.revision,
    obligations: JSON.stringify(obligations.map(({ key, relation }) => [key, relation])),
    observation: observationKey(observation),
  };
}

export function project(snapshot: Snapshot, nowMs: number): Projection {
  const obligations = projectEvidence(snapshot, nowMs);
  const items = projectItems(snapshot, obligations);
  const statuses = new Map(items.map(({ item, status }) => [item, status]));
  const fresh =
    snapshot.observation.coverage === "complete" && currentObservation(snapshot.observation, nowMs);
  const actions = projectActions(snapshot, statuses, nowMs, fresh);
  const pending = items.filter(({ status }) => status !== "verified");
  const questions = actions.filter((action) => action.class === "escalate_reserved");
  const next =
    actions.find(({ class: kind }) => kind === "execute_eligible" || kind === "reuse_decision") ??
    null;
  const close =
    items.length > 0 &&
    pending.length === 0 &&
    actions.every((action) => action.class === "verified_closed") &&
    fresh;
  return {
    obligations,
    items,
    actions,
    handoff: {
      pending,
      unresolved: obligations.filter(
        (entry) => entry.relation !== "informational" && !resolved(entry),
      ),
      next,
      questions,
    },
    closure: close ? closureStamp(snapshot, obligations) : null,
  };
}

type ClosureResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error:
        | "stale_plan"
        | "changed_obligations"
        | "changed_observation"
        | "closure_unverified";
    };

export function checkClosure(
  snapshot: Snapshot,
  expected: ClosurePrecondition,
  nowMs: number,
): ClosureResult {
  if (snapshot.plan !== expected.plan || snapshot.revision !== expected.revision) {
    return { ok: false, error: "stale_plan" };
  }
  const actual = project(snapshot, nowMs).closure;
  if (!actual) return { ok: false, error: "closure_unverified" };
  if (expected.obligations !== actual.obligations) {
    return { ok: false, error: "changed_obligations" };
  }
  if (expected.observation !== actual.observation) {
    return { ok: false, error: "changed_observation" };
  }
  return { ok: true };
}
