// The adapter supplies canonical host/repo, head when known and a stable visit per
// enqueue. Neither a later turn nor a wait exit establishes delivery.
type Fact = {
  host: string;
  repo: string;
  pr: number;
  head: string | null;
  thread: string;
  visit: string;
  outcome: "dequeued" | "closed" | "head-changed" | "unavailable";
};

type SafetyHold = "question" | "target-missing" | "snapshot-unreadable" | "schema";
type Input = {
  enabled: boolean;
  fact: Fact | null;
  detectedAt: number;
  now: number;
  // Fresh observation for this notice. Requeued means a confirmed later visit.
  forge: "unknown" | "current" | "merged" | "requeued" | "head-changed" | "reopened";
  target: "clear" | "gone" | SafetyHold;
  listener: "none" | "possible" | "unknown";
  // Recorded by the service or causally linked to a successful listener delivery.
  proof: { kind: "recorded" | "delivered"; fact: Fact } | null;
};

type Decision =
  | {
      action: "hold";
      reason: SafetyHold | "disabled" | "clock" | "batch" | "identity" | "forge" | "listener";
    }
  | { action: "drop"; reason: "obsolete" | "gone" }
  | { action: "suppress"; reason: "recorded" | "delivered" }
  | { action: "send"; reason: "unconfirmed" };

function sameFact(a: Fact, b: Fact): boolean {
  return (
    a.host === b.host &&
    a.repo === b.repo &&
    a.pr === b.pr &&
    a.head === b.head &&
    a.thread === b.thread &&
    a.visit === b.visit &&
    a.outcome === b.outcome
  );
}

// Keep the policy for uncertain listener evidence here until the owner decides.
function withoutProof(listener: Input["listener"], age: number): Decision {
  if (listener !== "none" && age < 45_000) return { action: "hold", reason: "listener" };
  return { action: "send", reason: "unconfirmed" };
}

/** Pure advice for one pending notice. Times are epoch milliseconds. */
export function decideNotice(input: Input): Decision {
  if (!input.enabled) return { action: "hold", reason: "disabled" };
  const { detectedAt, now, fact, forge, target, proof } = input;
  const age = now - detectedAt;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(detectedAt) || age < 0)
    return { action: "hold", reason: "clock" };
  if (age < 10_000) return { action: "hold", reason: "batch" };
  if (forge === "unknown") return { action: "hold", reason: "forge" };
  if (forge === "merged" || forge === "requeued") return { action: "drop", reason: "obsolete" };
  if (target === "gone") return { action: "drop", reason: "gone" };
  if (
    fact === null ||
    !fact.host.trim() ||
    !fact.repo.trim() ||
    !fact.thread.trim() ||
    !fact.visit.trim()
  )
    return { action: "hold", reason: "identity" };
  if (forge === "reopened" && fact.outcome === "closed")
    return { action: "drop", reason: "obsolete" };
  if (target !== "clear") return { action: "hold", reason: target };
  if (proof !== null && sameFact(fact, proof.fact))
    return { action: "suppress", reason: proof.kind };
  return withoutProof(input.listener, age);
}
