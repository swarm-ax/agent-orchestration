import type { Observation, Operation, Ref } from "./model.ts";

export function present(value: string): boolean {
  return value.trim() !== "" && value === value.trim();
}

export function validRef(ref: Ref): boolean {
  return ref.every(present);
}

export function refKey(ref: Ref): string {
  return JSON.stringify(ref);
}

export function compareText(first: string, second: string): number {
  if (first < second) return -1;
  return first === second ? 0 : 1;
}

export function decisionKey(plan: string, policyVersion: string, operation: Operation): string {
  return JSON.stringify([
    operation.class,
    [plan, operation.item],
    operation.operation,
    operation.verifiableTarget,
    [operation.actor, ...operation.permissionBoundary],
    operation.evidenceDigest,
    policyVersion,
  ]);
}

export function observationKey(observation: Observation): string {
  return JSON.stringify([
    observation.revision,
    observation.coverage,
    observation.observedAtMs,
    observation.expiresAtMs,
    observation.samples
      .map(({ ref, proof, integration }) =>
        JSON.stringify([
          ref,
          proof.status,
          proof.status === "duplicate" ? proof.successor : null,
          "target" in proof ? [proof.target, proof.commit] : null,
          integration ? [integration.status, integration.target, integration.commit] : null,
        ]),
      )
      .sort(),
  ]);
}
