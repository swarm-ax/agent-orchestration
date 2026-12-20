export type Ref = readonly [tracker: string, scope: string, kind: string, id: string];
type Integration = readonly [scope: string, targetRef: string];

export type Link = {
  readonly ref: Ref;
  readonly relation?: "required" | "dependency" | "informational";
  readonly integration?: Integration;
};

export type Item = {
  readonly id: string;
  readonly state: "ready" | "done" | "active" | "queued" | "paused";
  readonly links: readonly Link[];
  readonly after?: readonly string[];
};

export type Proof =
  | { readonly status: "open" | "completed" | "not_planned" | "closed_unmerged" }
  | { readonly status: "duplicate"; readonly successor?: Ref }
  | {
      readonly status: "merged" | "reachable";
      readonly target: Integration;
      readonly commit: string;
    };

export type Sample = {
  readonly ref: Ref;
  readonly proof: Proof;
  readonly integration?: Extract<Proof, { readonly commit: string }>;
};

export type Observation = {
  readonly revision: string;
  readonly coverage: "complete" | "partial" | "unavailable";
  readonly observedAtMs: number;
  readonly expiresAtMs: number;
  readonly samples: readonly Sample[];
};

export type Disposition = {
  readonly obligation: string;
  readonly policyVersion: string;
  readonly authority: string;
  readonly expiresAtMs: number;
};

export type Operation = {
  readonly id: string;
  readonly item: string;
  readonly actor: string;
  readonly priority: number;
  readonly fallbackOnly?: true;
  readonly class: "routine" | "material" | "protected";
  readonly operation: string;
  readonly verifiableTarget: readonly [scope: string, object: string, revision: string];
  readonly permissionBoundary: readonly [scope: string, limit: number, cost: number];
  readonly evidenceDigest: string;
  readonly policy:
    | { readonly mode: "granted" | "prohibited" }
    | { readonly mode: "reserved"; readonly authority: string };
  readonly wait?: {
    readonly sinceMs: number;
    readonly alertAfterMs: number | "off";
    readonly fallbackAtMs?: number;
    readonly fallback?: string;
  };
};

export type Authorization = {
  readonly key: string;
  readonly authority: string;
  readonly expiresAtMs: number;
};

export type Decision = Authorization & { readonly verdict: "approved" | "denied" | "revoked" };

export type Snapshot = {
  readonly plan: string;
  readonly revision: string;
  readonly policyVersion: string;
  readonly items: readonly Item[];
  readonly observation: Observation;
  readonly dispositionAuthority: string;
  readonly dispositions: readonly Disposition[];
  readonly operations: readonly Operation[];
  readonly grants: readonly Authorization[];
  readonly decisions: readonly Decision[];
};

export type Obligation = {
  readonly item: string;
  readonly ref: Ref;
  readonly integration?: Integration;
  readonly relation: NonNullable<Link["relation"]> | "ambiguous";
  readonly key: string;
};

export type Evidence =
  | "verified"
  | "abandoned"
  | "open"
  | "ambiguous_link"
  | "invalid_link"
  | "stale_observation"
  | "incomplete_observation"
  | "missing_sample"
  | "duplicate_sample"
  | "unverified_successor"
  | "nonterminal_outcome"
  | "missing_integration";

export type ObligationStatus = Obligation & { readonly evidence: Evidence };

type ActionClass =
  | "execute_eligible"
  | "reconcile_evidence"
  | "reuse_decision"
  | "escalate_reserved"
  | "verified_closed"
  | "blocked";

export type Action = {
  readonly operation: string;
  readonly item: string;
  readonly key: string;
  readonly class: ActionClass;
  readonly reason: string;
  readonly authority?: string;
  readonly alert?: boolean;
};
