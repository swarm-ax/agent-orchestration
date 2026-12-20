export type WakeupKind = "completion" | "owner" | "error" | "blocker" | "status";

export interface WakeupEvent {
  readonly id: string;
  readonly kind: WakeupKind;
  readonly source: string;
  readonly summary: string;
  readonly atMs: number;
  readonly expectedGroup?: string;
}

export interface WakeupBatch {
  readonly events: readonly WakeupEvent[];
  readonly reason: "urgent" | "group-complete" | "expired" | "capacity";
}

export interface WakeupCoalescerOptions {
  readonly windowMs?: number;
  readonly maxPending?: number;
  readonly maxGroups?: number;
}

function requireText(value: string, field: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
}

function requireTimestamp(value: number): void {
  if (!Number.isFinite(value)) throw new RangeError("timestamp must be finite");
}

function validateEvent(event: WakeupEvent): void {
  requireText(event.id, "id");
  requireText(event.source, "source");
  requireText(event.summary, "summary");
  requireTimestamp(event.atMs);
  if (event.expectedGroup !== undefined) requireText(event.expectedGroup, "expectedGroup");
  if (!["completion", "owner", "error", "blocker", "status"].includes(event.kind)) {
    throw new TypeError("unknown wakeup kind");
  }
}

export class WakeupCoalescer {
  readonly #windowMs: number;
  readonly #maxPending: number;
  readonly #maxGroups: number;
  readonly #pending = new Map<string, WakeupEvent>();
  readonly #groups = new Map<string, Set<string>>();
  #windowStartMs: number | undefined;

  constructor({
    windowMs = 20_000,
    maxPending = 256,
    maxGroups = 256,
  }: WakeupCoalescerOptions = {}) {
    if (!Number.isInteger(windowMs) || windowMs <= 0) {
      throw new RangeError("windowMs must be a positive integer");
    }
    if (!Number.isInteger(maxPending) || maxPending <= 0) {
      throw new RangeError("maxPending must be a positive integer");
    }
    if (!Number.isInteger(maxGroups) || maxGroups <= 0) {
      throw new RangeError("maxGroups must be a positive integer");
    }
    this.#windowMs = windowMs;
    this.#maxPending = maxPending;
    this.#maxGroups = maxGroups;
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  expectGroup(group: string, ids: Iterable<string>): void {
    requireText(group, "group");
    const remaining = new Set(ids);
    if (remaining.size === 0) throw new RangeError("group must have expected IDs");
    for (const id of remaining) requireText(id, "expected ID");
    if (!this.#groups.has(group) && this.#groups.size >= this.#maxGroups) {
      const oldest = this.#groups.keys().next().value;
      if (oldest !== undefined) this.#groups.delete(oldest);
    }
    this.#groups.set(group, remaining);
  }

  cancelGroup(group: string): boolean {
    requireText(group, "group");
    return this.#groups.delete(group);
  }

  push(event: WakeupEvent): WakeupBatch | undefined {
    validateEvent(event);
    if (this.#pending.has(event.id)) return undefined;

    if (event.kind === "owner" || event.kind === "error" || event.kind === "blocker") {
      return this.#flush("urgent", event);
    }
    if (this.#completeGroup(event)) return this.#flush("group-complete", event);
    if (this.#pending.size === this.#maxPending) return this.#flush("capacity", event);
    this.#windowStartMs ??= event.atMs;
    this.#pending.set(event.id, { ...event });
    return undefined;
  }

  poll(nowMs: number): WakeupBatch | undefined {
    requireTimestamp(nowMs);
    if (this.#windowStartMs !== undefined && nowMs - this.#windowStartMs >= this.#windowMs) {
      return this.#flush("expired");
    }
    return undefined;
  }

  #completeGroup(event: WakeupEvent): boolean {
    if (event.kind !== "completion" || event.expectedGroup === undefined) return false;
    const remaining = this.#groups.get(event.expectedGroup);
    if (remaining?.delete(event.id) !== true || remaining.size !== 0) return false;
    this.#groups.delete(event.expectedGroup);
    return true;
  }

  #flush(reason: WakeupBatch["reason"], event?: WakeupEvent): WakeupBatch {
    const events = [...this.#pending.values()];
    if (event !== undefined) events.push({ ...event });
    this.#pending.clear();
    this.#windowStartMs = undefined;
    return { events, reason };
  }
}
