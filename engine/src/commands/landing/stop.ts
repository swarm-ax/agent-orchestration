// How a land-check decision ends early: the exit code, the `action:` line and what the gate records.

export type LandingStop = {
  readonly rc: number;
  /** The printed `action: ` text, or null. */
  readonly action: string | null;
  /** The reason `_Gate.hold` records (null with `record=False` or a plain `core._action`). */
  readonly recorded: string | null;
  /** `gate.last_reason` afterwards. */
  readonly lastReason: string | null;
  /** `a._landing_recovery` set on the way, when one-call landing prints it as the retry. */
  readonly recovery?: string;
  /** `gate.passed()` ran first: the gate records a pass. */
  readonly passed?: true;
  /** `gate.inputs = None` ran first: the gate records the hold without its input digest. */
  readonly withoutInputs?: true;
  /** `gate.repo`, `gate.now` and `gate.grants` when the decision set them before the hold. */
  readonly gate?: GateContext;
};

/** What the gate records a hold under, once the repository identity is known. */
export type GateContext = {
  readonly repo: string | null;
  /** Epoch milliseconds; no gate record reads an offset from here. */
  readonly now: number;
  readonly grants: Readonly<Record<string, string>>;
};

export const HOLD = "hold landing; ";
export const INPUTS_CHANGED = "landing inputs changed";

/** `gate.hold(reason, action, record=record)`. */
export const hold = (reason: string, action: string | null, record = true): LandingStop => ({
  rc: 3,
  action,
  recorded: record ? reason : null,
  lastReason: reason,
});

/** `core._action(action)` and `return rc`: an early stop the gate does not record. */
export const stop = (action: string, rc = 3): LandingStop => ({
  rc,
  action,
  recorded: null,
  lastReason: null,
});

/** A Python `ValueError` whose text the caller turns into a hold; `recovery` is `a._landing_recovery`. */
export class LandingError extends Error {
  readonly recovery: string | undefined;
  constructor(message: string, recovery?: string) {
    super(message);
    this.recovery = recovery;
  }
}

/** A Python `TimeoutError`: the wait-checks deadline passed while a port read. */
export class LandingTimeout extends Error {}
