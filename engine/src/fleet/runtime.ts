import type { BurstShaper } from "../singleflight/entry.ts";
import { fleetDefaults, observerShaper, resolveFleetConfig, type FleetConfig } from "./config.ts";
import { OwnerDigest, type DigestInput, type DigestResult } from "./digest.ts";
import { ownershipSnapshot, type DoctorEntry } from "./doctor.ts";

const dayMs = 86_400_000;

/** Daemon-side state of the fleet features: config, the per-day digest ledger, the doctor. */
export class FleetRuntime {
  readonly config: FleetConfig;
  readonly #digest: OwnerDigest;

  constructor(config: FleetConfig = resolveFleetConfig(process.env, fleetDefaults)) {
    this.config = config;
    this.#digest = new OwnerDigest({ cap: config.digest.dailyCap, nowMs: Date.now });
  }

  observerShaper(): BurstShaper<() => void> {
    return observerShaper(this.config.observer);
  }

  // Kill switch AO_FLEET_DIGEST=off: an empty digest, nothing remembered.
  digest(input: DigestInput, nowMs = Date.now()): DigestResult {
    if (this.config.digest.enabled) return this.#digest.collect(input, nowMs);
    return {
      day: Math.floor(nowMs / dayMs),
      cap: this.config.digest.dailyCap,
      items: [],
      policyReuses: [],
      suppressed: 0,
      pushNotices: [],
    };
  }

  // One local read, no side effects. The answering daemon is alive by definition; its
  // state store lives in the same process, so it adds no separate owner to report.
  doctor(ownerWorktree: string, callerWorktree?: string): DoctorEntry[] {
    const facts = [{ service: "daemon", ownerWorktree, pid: process.pid, alive: true }];
    return ownershipSnapshot(facts, callerWorktree);
  }
}
