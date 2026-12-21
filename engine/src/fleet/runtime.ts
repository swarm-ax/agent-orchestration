import { BatchObserver, ForgeClient, type BurstShaper } from "../singleflight/entry.ts";
import { CapacityLedger } from "./capacity.ts";
import {
  fleetDefaults,
  forgeToken,
  observerShaper,
  resolveFleetConfig,
  type FleetConfig,
} from "./config.ts";
import { OwnerDigest, type DigestInput, type DigestResult } from "./digest.ts";
import { ownershipSnapshot, type DoctorEntry } from "./doctor.ts";
import type { ReconcileDeps } from "./reconcile.ts";

/** Test seams: the forge transport and credential. Defaults: ForgeClient's fetch, forgeToken. */
export type FleetForge = { readonly fetchImpl?: typeof fetch; readonly token?: string | undefined };

const dayMs = 86_400_000;

/** Daemon-side fleet state: config, digest ledger, capacity claims, forge access, doctor. */
export class FleetRuntime {
  readonly config: FleetConfig;
  readonly capacity: CapacityLedger;
  readonly forgeToken: string | undefined;
  readonly #digest: OwnerDigest;
  readonly #fetch: typeof fetch | undefined;

  constructor(
    config: FleetConfig = resolveFleetConfig(process.env, fleetDefaults),
    forge: FleetForge = {},
  ) {
    this.config = config;
    this.capacity = new CapacityLedger(config.capacity);
    this.forgeToken = "token" in forge ? forge.token : forgeToken(process.env);
    this.#digest = new OwnerDigest({ cap: config.digest.dailyCap, nowMs: Date.now });
    this.#fetch = forge.fetchImpl;
  }

  observerShaper(): BurstShaper<() => void> {
    return observerShaper(this.config.observer);
  }

  createObserver(shaper: BurstShaper<() => void>): BatchObserver {
    const client = new ForgeClient({
      shaper,
      ...(this.forgeToken === undefined ? {} : { token: this.forgeToken }),
      ...(this.#fetch === undefined ? {} : { fetchImpl: this.#fetch }),
    });
    return new BatchObserver({ client, shaper, maxConcurrency: this.config.observer.concurrency });
  }

  reconcileDeps(observer: BatchObserver): ReconcileDeps {
    const { enabled, concurrency } = this.config.observer;
    return { observer, enabled, token: this.forgeToken, capacity: this.capacity, concurrency };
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
