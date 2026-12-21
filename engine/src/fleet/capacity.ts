import { randomUUID } from "node:crypto";

import type { FleetConfig } from "./config.ts";

type Claim = { readonly agent: string; readonly repo: string; readonly expiresAtMs: number };

type ClaimReason = "granted" | "unmanaged" | "repo-full" | "queued-behind" | "fair-share";
export type ClaimDecision = {
  readonly granted: boolean;
  readonly reason: ClaimReason;
  readonly claimId: string | null;
  readonly limit: number;
  readonly held: number;
  /** 0 when granted, else the 1-based place in the repo's queue (0 when the queue is full). */
  readonly position: number;
};

const maxEntries = 4096;
/** GitHub owner/name is case-insensitive: every ledger path keys on this one spelling (A2 r3). */
export const repoKey = (repo: string): string => repo.toLowerCase();
const total = (counts: Iterable<number>): number => [...counts].reduce((a, b) => a + b, 0);

/**
 * Per-repo claim slots sized by measured forge contention (AIMD: a contended answer halves the
 * slots, a clean one adds one back, never below 1 or above perRepo). Agents share a repo's
 * slots fairly: while others wait nobody holds more than floor(limit / contenders), and the
 * oldest waiter under its share is served first, so a retrying waiter is never overtaken.
 * Claims lease for leaseMs; a waiter that stops retrying for waitMs loses its place.
 */
export class CapacityLedger {
  readonly #config: FleetConfig["capacity"];
  readonly #claims = new Map<string, Claim>();
  readonly #limits = new Map<string, number>();
  // Repos past a full table share one limit (fail safe): a 429 is never dropped, and no reduction
  // is evicted, so only a repo's own answers restore its slots (A2 r2 F1).
  #overflow: number | undefined;
  // repo -> agent -> last retry; insertion order is the queue order.
  readonly #waiters = new Map<string, Map<string, number>>();
  readonly #instance = randomUUID(); // ids from before a daemon restart never match (R6 F1)
  #seq = 0;

  constructor(config: FleetConfig["capacity"]) {
    this.#config = config;
  }

  limit(repo: string): number {
    return this.#limits.get(repoKey(repo)) ?? this.#overflow ?? this.#config.perRepo;
  }

  /** One forge answer for `repo`: a 429 halves its slots, any other answer adds one back. */
  observe(spelled: string, contended: boolean): number {
    const repo = repoKey(spelled);
    const current = this.limit(repo);
    const next = contended
      ? Math.max(1, Math.floor(current / 2))
      : Math.min(this.#config.perRepo, current + 1);
    const reduced = next < this.#config.perRepo;
    if (this.#limits.has(repo) || (contended && this.#limits.size < maxEntries)) {
      if (reduced) this.#limits.set(repo, next);
      else this.#limits.delete(repo);
    } else if (contended || this.#overflow !== undefined)
      this.#overflow = reduced ? next : undefined;
    return next;
  }

  claim(agent: string, spelled: string, nowMs: number): ClaimDecision {
    const repo = repoKey(spelled);
    const limit = this.limit(repo);
    if (!this.#config.enabled)
      return { granted: true, reason: "unmanaged", claimId: null, limit, held: 0, position: 0 };
    this.#expire(nowMs);
    const holders = this.#holders(repo);
    const used = total(holders.values());
    const waiters = this.#waiters.get(repo) ?? new Map<string, number>();
    const contenders = new Set([...holders.keys(), ...waiters.keys(), agent]).size;
    const share = Math.max(1, Math.floor(limit / contenders));
    const held = holders.get(agent) ?? 0;
    const head = [...waiters.keys()].find((name) => (holders.get(name) ?? 0) < share);
    const othersWait = [...waiters.keys()].some((name) => name !== agent);
    let reason: ClaimReason = "granted";
    if (used >= limit || this.#claims.size >= maxEntries) reason = "repo-full";
    else if (othersWait && held >= share) reason = "fair-share";
    else if (head !== undefined && head !== agent) reason = "queued-behind";
    if (reason !== "granted") {
      if (waiters.has(agent) || this.#queued() < maxEntries) waiters.set(agent, nowMs);
      if (waiters.size > 0) this.#waiters.set(repo, waiters);
      const position = [...waiters.keys()].indexOf(agent) + 1;
      return { granted: false, reason, claimId: null, limit, held, position };
    }
    waiters.delete(agent);
    if (waiters.size === 0) this.#waiters.delete(repo);
    const claimId = `${this.#instance}:${++this.#seq}`;
    this.#claims.set(claimId, { agent, repo, expiresAtMs: nowMs + this.#config.leaseMs });
    return { granted: true, reason, claimId, limit, held: held + 1, position: 0 };
  }

  release(claimId: string): boolean {
    return this.#claims.delete(claimId);
  }

  status(nowMs: number): { repo: string; limit: number; used: number; waiting: number }[] {
    this.#expire(nowMs);
    const repos = new Set([...this.#limits.keys(), ...this.#waiters.keys()]);
    for (const claim of this.#claims.values()) repos.add(claim.repo);
    return [...repos].sort().map((repo) => {
      const used = total(this.#holders(repo).values());
      return { repo, limit: this.limit(repo), used, waiting: this.#waiters.get(repo)?.size ?? 0 };
    });
  }

  #queued = (): number => total([...this.#waiters.values()].map((queue) => queue.size));

  #holders(repo: string): Map<string, number> {
    const holders = new Map<string, number>();
    for (const claim of this.#claims.values())
      if (claim.repo === repo) holders.set(claim.agent, (holders.get(claim.agent) ?? 0) + 1);
    return holders;
  }

  #expire(nowMs: number): void {
    for (const [id, claim] of this.#claims) if (claim.expiresAtMs <= nowMs) this.#claims.delete(id);
    for (const [repo, queue] of this.#waiters) {
      for (const [agent, seenAtMs] of queue)
        if (seenAtMs + this.#config.waitMs <= nowMs) queue.delete(agent);
      if (queue.size === 0) this.#waiters.delete(repo);
    }
  }
}
