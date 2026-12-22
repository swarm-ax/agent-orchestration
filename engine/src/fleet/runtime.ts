import type { ShaperTask } from "../singleflight/burst-shaper.ts";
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

/** Aborts each forge request after ms (AO_FLEET_FORGE_TIMEOUT_MS), so a hung read frees its slot;
 * the timer guards the body too and is cleared once the fetch fails or the body ends, is
 * cancelled, or errors on an abort (the pipe then aborts the transform, which runs `cancel`). */
function boundedFetch(fetchImpl: typeof fetch, ms: number): typeof fetch {
  return async (input, init) => {
    const abort = new AbortController();
    const timer = setTimeout(() => {
      abort.abort(new Error(`Forge request timed out after ${ms} ms`));
    }, ms).unref();
    const release = () => clearTimeout(timer);
    const signal = init?.signal ? AbortSignal.any([init.signal, abort.signal]) : abort.signal;
    try {
      const response = await fetchImpl(input, { ...init, signal });
      if (response.body === null) release();
      if (response.body === null) return response;
      // `cancel` runs when the reader drops the body; Node supports it, the DOM types lag.
      const hooks: Transformer<Uint8Array, Uint8Array> & { cancel: () => void } = {
        flush: release,
        cancel: release,
      };
      const guard = new TransformStream<Uint8Array, Uint8Array>(hooks);
      const { status, statusText, headers } = response;
      return new Response(response.body.pipeThrough(guard), { status, statusText, headers });
    } catch (error) {
      release();
      throw error;
    }
  };
}

/** Daemon-side fleet state: config, digest ledger, capacity claims, forge access, doctor. */
export class FleetRuntime {
  readonly config: FleetConfig;
  readonly capacity: CapacityLedger;
  readonly forgeToken: string | undefined;
  readonly #digest: OwnerDigest;
  readonly #fetch: typeof fetch | undefined;
  #shaper: BurstShaper<ShaperTask> | undefined;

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

  /** One shaper per runtime: the observer's and the one reconcile checks admission against. */
  observerShaper(): BurstShaper<ShaperTask> {
    return (this.#shaper ??= observerShaper(this.config.observer));
  }

  createObserver(shaper: BurstShaper<ShaperTask>): BatchObserver {
    const client = new ForgeClient({
      shaper,
      fetchImpl: boundedFetch(this.#fetch ?? globalThis.fetch, this.config.observer.forgeTimeoutMs),
      ...(this.forgeToken === undefined ? {} : { token: this.forgeToken }),
    });
    const { concurrency: maxConcurrency } = this.config.observer;
    // Capacity learns from every forge answer the daemon's observer gets, once per HTTP request.
    const onForge = (repo: string, limited: boolean) => this.capacity.observe(repo, limited);
    return new BatchObserver({ client, shaper, maxConcurrency, onForge });
  }

  reconcileDeps(observer: BatchObserver): ReconcileDeps {
    const { enabled, concurrency } = this.config.observer;
    const boardAdmitted = this.observerShaper().admits("P2");
    return { observer, enabled, token: this.forgeToken, concurrency, boardAdmitted };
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
