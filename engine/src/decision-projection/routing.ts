import { compareText, decisionKey, present } from "./identity.ts";
import type { Action, Authorization, Operation, Snapshot } from "./model.ts";

export type ItemStatus = "open" | "waiting" | "reconcile" | "verified";

function validOperation(operation: Operation): boolean {
  const [scope, limit, cost] = operation.permissionBoundary;
  return (
    [operation.id, operation.actor, operation.operation, operation.evidenceDigest, scope].every(
      present,
    ) &&
    operation.verifiableTarget.every(present) &&
    scope === operation.verifiableTarget[0] &&
    Number.isSafeInteger(operation.priority) &&
    Number.isSafeInteger(limit) &&
    Number.isSafeInteger(cost) &&
    limit >= 0 &&
    cost >= 0
  );
}

function currentAuthorization(
  authorization: Authorization,
  authority: string,
  nowMs: number,
): boolean {
  return (
    authorization.authority === authority &&
    Number.isSafeInteger(authorization.expiresAtMs) &&
    nowMs < authorization.expiresAtMs
  );
}

function authorizedGrant(
  snapshot: Snapshot,
  operation: Operation,
  key: string,
  nowMs: number,
): boolean {
  const grants = snapshot.grants.filter((grant) => grant.key === key);
  const [grant] = grants;
  const [, limit, cost] = operation.permissionBoundary;
  return (
    operation.policy.mode === "granted" &&
    cost <= limit &&
    grants.length === 1 &&
    grant !== undefined &&
    currentAuthorization(grant, operation.actor, nowMs)
  );
}

function reservedAction(
  snapshot: Snapshot,
  operation: Operation,
  base: Pick<Action, "key" | "item" | "operation">,
  authority: string,
  nowMs: number,
): Action {
  const records = snapshot.decisions.filter((decision) => decision.key === base.key);
  const [record] = records;
  if (records.length > 1 || (record && record.authority !== authority)) {
    return { ...base, class: "blocked", reason: "decision_conflict" };
  }
  if (record && record.verdict !== "approved") {
    return { ...base, class: "blocked", reason: record.verdict };
  }
  if (record && currentAuthorization(record, authority, nowMs)) {
    return { ...base, class: "reuse_decision", reason: "current_approval" };
  }
  const wait = operation.wait;
  const alert =
    wait !== undefined &&
    wait.alertAfterMs !== "off" &&
    Number.isSafeInteger(wait.sinceMs) &&
    wait.sinceMs >= 0 &&
    Number.isSafeInteger(wait.alertAfterMs) &&
    wait.alertAfterMs >= 0 &&
    nowMs - wait.sinceMs >= wait.alertAfterMs;
  return { ...base, class: "escalate_reserved", reason: "approval_required", authority, alert };
}

function route(
  snapshot: Snapshot,
  operation: Operation,
  status: ItemStatus | undefined,
  key: string,
  nowMs: number,
): Action {
  const base = { key, item: operation.item, operation: operation.id };
  if (
    !validOperation(operation) ||
    !status ||
    (operation.fallbackOnly === true &&
      (operation.policy.mode !== "granted" || operation.class !== "routine"))
  ) {
    return { ...base, class: "blocked", reason: "invalid_operation" };
  }
  if (status === "waiting") return { ...base, class: "blocked", reason: "item_waiting" };
  if (status === "reconcile") {
    return { ...base, class: "reconcile_evidence", reason: "item_evidence" };
  }
  if (status === "verified" && operation.class === "routine") {
    return { ...base, class: "verified_closed", reason: "verified_obligations" };
  }
  if (operation.policy.mode === "reserved" && present(operation.policy.authority)) {
    return reservedAction(snapshot, operation, base, operation.policy.authority, nowMs);
  }
  if (authorizedGrant(snapshot, operation, key, nowMs)) {
    return { ...base, class: "execute_eligible", reason: "current_grant" };
  }
  return { ...base, class: "blocked", reason: "no_applicable_permission" };
}

function fallbackDue(operation: Operation, nowMs: number): boolean {
  const at = operation.wait?.fallbackAtMs;
  return at !== undefined && Number.isSafeInteger(at) && at >= 0 && at <= nowMs;
}

export function projectActions(
  snapshot: Snapshot,
  statuses: ReadonlyMap<string, ItemStatus>,
  nowMs: number,
  fresh: boolean,
): Action[] {
  const operations = [...snapshot.operations].sort(
    (first, second) => first.priority - second.priority || compareText(first.id, second.id),
  );
  const keys = new Map<string, number>();
  const ids = new Map<string, number>();
  for (const operation of operations) {
    const key = decisionKey(snapshot.plan, snapshot.policyVersion, operation);
    keys.set(key, (keys.get(key) ?? 0) + 1);
    ids.set(operation.id, (ids.get(operation.id) ?? 0) + 1);
  }
  const actions: Action[] = [];
  for (const operation of operations) {
    const key = decisionKey(snapshot.plan, snapshot.policyVersion, operation);
    if (keys.get(key) !== 1 || ids.get(operation.id) !== 1) {
      actions.push({
        key,
        operation: operation.id,
        item: operation.item,
        class: "blocked",
        reason: "operation_conflict",
      });
    } else {
      const status = statuses.get(operation.item);
      actions.push(
        route(
          snapshot,
          operation,
          fresh || status === "waiting" ? status : "reconcile",
          key,
          nowMs,
        ),
      );
    }
  }
  const fallbackIds = new Set(
    operations
      .filter(
        (operation) =>
          operation.fallbackOnly === true &&
          operation.class === "routine" &&
          operation.policy.mode === "granted",
      )
      .map(({ id }) => id),
  );
  const enabled = new Set<string>();
  for (const [index, operation] of operations.entries()) {
    const action = actions[index];
    const fallback = operation.wait?.fallback;
    if (
      action?.class === "escalate_reserved" &&
      fallback !== undefined &&
      present(fallback) &&
      fallbackDue(operation, nowMs)
    ) {
      enabled.add(fallback);
    }
  }
  return actions.filter(
    (action) =>
      !fallbackIds.has(action.operation) ||
      (enabled.has(action.operation) && action.class === "execute_eligible"),
  );
}
