import { compareText, present, refKey, validRef } from "./identity.ts";
import type {
  Evidence,
  Item,
  Obligation,
  ObligationStatus,
  Observation,
  Proof,
  Ref,
  Sample,
  Snapshot,
} from "./model.ts";

function expand(plan: string, item: Item): Obligation[] {
  const links = new Map<string, Obligation>();
  for (const link of item.links) {
    const ref = refKey(link.ref);
    const key = JSON.stringify([plan, item.id, link.ref, link.integration ?? null]);
    const previous = links.get(ref);
    const relation = link.relation ?? "ambiguous";
    if (
      previous &&
      (previous.relation === "ambiguous" || previous.relation !== relation || previous.key !== key)
    ) {
      links.set(ref, {
        ref: link.ref,
        item: item.id,
        relation: "ambiguous",
        key: JSON.stringify([plan, item.id, link.ref, null]),
      });
    } else {
      links.set(ref, { ...link, item: item.id, relation, key });
    }
  }
  return [...links.values()];
}

export function currentObservation(observation: Observation, nowMs: number): boolean {
  return (
    present(observation.revision) &&
    Number.isSafeInteger(nowMs) &&
    Number.isSafeInteger(observation.observedAtMs) &&
    Number.isSafeInteger(observation.expiresAtMs) &&
    observation.observedAtMs >= 0 &&
    observation.observedAtMs <= nowMs &&
    nowMs < observation.expiresAtMs
  );
}

type SampleIndex = ReadonlyMap<string, Sample | null>;

function indexSamples(observation: Observation): SampleIndex {
  const samples = new Map<string, Sample | null>();
  for (const sample of observation.samples) {
    const key = refKey(sample.ref);
    samples.set(key, samples.has(key) ? null : sample);
  }
  return samples;
}

function terminalSample(ref: Ref, samples: SampleIndex): Sample | Evidence {
  const visited = new Set<string>();
  let current = ref;
  while (validRef(current)) {
    const key = refKey(current);
    if (visited.has(key)) return "unverified_successor";
    const sample = samples.get(key);
    if (sample === null) return "duplicate_sample";
    if (sample === undefined) return visited.size === 0 ? "missing_sample" : "unverified_successor";
    if (sample.proof.status !== "duplicate") return sample;
    if (!sample.proof.successor) return "unverified_successor";
    visited.add(key);
    current = sample.proof.successor;
  }
  return "unverified_successor";
}

function isIntegration(proof: Proof): proof is Extract<Proof, { readonly commit: string }> {
  return proof.status === "merged" || proof.status === "reachable";
}

function positive(sample: Sample, obligation: Obligation): Evidence {
  const proof = sample.proof;
  if (proof.status === "open") return "open";
  if (proof.status !== "completed" && !isIntegration(proof)) return "nonterminal_outcome";
  const integration = isIntegration(proof) ? proof : sample.integration;
  if (integration && (!present(integration.commit) || !integration.target.every(present))) {
    return "missing_integration";
  }
  if (
    obligation.integration &&
    (!integration || JSON.stringify(integration.target) !== JSON.stringify(obligation.integration))
  ) {
    return "missing_integration";
  }
  return "verified";
}

function dispositionApplies(snapshot: Snapshot, key: string, nowMs: number): boolean {
  const dispositions = snapshot.dispositions.filter(
    (disposition) => disposition.obligation === key,
  );
  const [disposition] = dispositions;
  return (
    dispositions.length === 1 &&
    disposition !== undefined &&
    present(snapshot.dispositionAuthority) &&
    disposition.authority === snapshot.dispositionAuthority &&
    disposition.policyVersion === snapshot.policyVersion &&
    Number.isSafeInteger(nowMs) &&
    Number.isSafeInteger(disposition.expiresAtMs) &&
    nowMs >= 0 &&
    nowMs < disposition.expiresAtMs
  );
}

function evaluate(
  snapshot: Snapshot,
  obligation: Obligation,
  samples: SampleIndex,
  nowMs: number,
): Evidence {
  if (
    !validRef(obligation.ref) ||
    (obligation.integration !== undefined && obligation.integration.some((part) => !present(part)))
  ) {
    return "invalid_link";
  }
  if (obligation.relation === "ambiguous") return "ambiguous_link";
  if (obligation.relation === "required" && dispositionApplies(snapshot, obligation.key, nowMs)) {
    return "abandoned";
  }
  if (!currentObservation(snapshot.observation, nowMs)) return "stale_observation";
  if (snapshot.observation.coverage !== "complete") return "incomplete_observation";
  const sample = terminalSample(obligation.ref, samples);
  return typeof sample === "string" ? sample : positive(sample, obligation);
}

export function projectEvidence(snapshot: Snapshot, nowMs: number): ObligationStatus[] {
  const samples = indexSamples(snapshot.observation);
  return snapshot.items
    .flatMap((item) => expand(snapshot.plan, item))
    .sort((first, second) => compareText(first.key, second.key))
    .map((obligation) => ({
      ...obligation,
      evidence: evaluate(snapshot, obligation, samples, nowMs),
    }));
}
