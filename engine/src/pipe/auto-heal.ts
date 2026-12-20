export type PreflightError = { readonly code: string; readonly repair: string };
export type AutoHealInput = {
  readonly missingShas: readonly string[];
  readonly errors?: readonly PreflightError[];
};

export type FetchAction = {
  readonly sha: string;
  readonly command: readonly [
    "git",
    "fetch",
    "--no-tags",
    "--refmap=",
    "--no-recurse-submodules",
    "--no-prune",
    "--no-prune-tags",
    "origin",
    string,
  ];
};

export type AutoHealPlan = {
  readonly healed: readonly FetchAction[];
  readonly repairs: readonly PreflightError[];
};

const fetchLimit = 16;

function isSha(value: string): boolean {
  return (
    value.length >= 7 &&
    value.length <= 64 &&
    value.split("").every((digit) => "0123456789abcdef".includes(digit))
  );
}

/** Plans object fetches while disabling implicit ref updates from local Git configuration. */
export function planAutoHeal(input: AutoHealInput): AutoHealPlan {
  const healed: FetchAction[] = [];
  const repairs = [...(input.errors ?? [])];
  for (const sha of new Set(input.missingShas.map((value) => value.toLowerCase()))) {
    if (!isSha(sha)) {
      repairs.push({
        code: "invalid-sha",
        repair: "Supply a hexadecimal commit SHA of 7 to 64 characters.",
      });
    } else if (healed.length >= fetchLimit) {
      repairs.push({
        code: "fetch-limit",
        repair: `Fetch commit ${sha} in a later preflight batch.`,
      });
    } else {
      healed.push({
        sha,
        command: [
          "git",
          "fetch",
          "--no-tags",
          "--refmap=",
          "--no-recurse-submodules",
          "--no-prune",
          "--no-prune-tags",
          "origin",
          sha,
        ],
      });
    }
  }
  return { healed, repairs };
}

const effortRanks = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4, ultra: 5 } as const;

export type EffortClampInput = {
  readonly requestedEffort: string;
  readonly observedEffort: string;
  readonly tierFloorEffort: string;
  readonly strictEffort?: boolean;
  readonly expiresAtMs?: number;
  readonly nowMs?: number;
};

export type EffortClampResult =
  | { allow: true; advisory?: string }
  | { allow: false; reason: string; repair: string };

function effortRank(effort: string): number | undefined {
  if (!Object.hasOwn(effortRanks, effort)) return undefined;
  return effortRanks[effort as keyof typeof effortRanks];
}

export function evaluateEffortClamp(input: EffortClampInput): EffortClampResult {
  const requested = effortRank(input.requestedEffort);
  const observed = effortRank(input.observedEffort);
  const floor = effortRank(input.tierFloorEffort);
  if (requested === undefined || observed === undefined || floor === undefined) {
    return {
      allow: false,
      reason: "unknown-effort",
      repair: "Use low, medium, high, xhigh, max, or ultra.",
    };
  }
  if (input.expiresAtMs !== undefined) {
    const now = input.nowMs;
    if (
      now === undefined ||
      !Number.isFinite(now) ||
      !Number.isFinite(input.expiresAtMs) ||
      now >= input.expiresAtMs
    ) {
      return {
        allow: false,
        reason: "stale-effort",
        repair: "Refresh the observed effort with a current timestamp.",
      };
    }
  }
  if (observed < floor) {
    return {
      allow: false,
      reason: "below-floor",
      repair: `Use a harness that reaches ${input.tierFloorEffort}.`,
    };
  }
  if (observed >= requested) return { allow: true };
  if (input.strictEffort === true) {
    return {
      allow: false,
      reason: "strict-effort",
      repair: `Use a harness that reaches ${input.requestedEffort}.`,
    };
  }
  return {
    allow: true,
    advisory: `Observed ${input.observedEffort} effort meets the ${input.tierFloorEffort} floor.`,
  };
}
