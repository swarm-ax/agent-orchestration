import { markWrite } from "../../slice-router/wrote.ts";
import { deferNow, deferralReason } from "../shared/result.ts";
import type { ProbeSample } from "./probe-barrier.ts";
import type * as h from "./probe-live-args.ts";
import type { ProbeRecord } from "./probe-sample-helpers.ts";
import type { AssetsFileOps } from "./transaction.ts";

const stepPath = (base: string, name: string): string =>
  name === ".."
    ? base.slice(0, base.lastIndexOf("/")) || "/"
    : base === "/"
      ? `/${name}`
      : `${base}/${name}`;

// Resolve symlinks before `..` like POSIX realpath, allowing directory-style trailing `/` targets.
export function realClaudeAccount(open: string, ops: AssetsFileOps): string {
  const queue = open.split("/").reverse();
  let current = open.startsWith("/") ? "/" : ops.realpathCwd();
  let hops = 0;
  let requireDir = open.endsWith("/");
  try {
    while (queue.length > 0) {
      const part = queue.pop();
      if (part === undefined || part === "" || part === ".") continue;
      if (part === "..") {
        current = stepPath(current, "..");
        continue;
      }
      const next = stepPath(current, part);
      const info = ops.lstat(next);
      if (info === undefined || !info.isSymbolicLink) {
        current = next;
        continue;
      }
      if (++hops > 40) deferNow("unknown probe identity");
      const target = ops.readlink(next);
      if (queue.length === 0 && target.endsWith("/")) requireDir = true;
      if (target.startsWith("/")) current = "/";
      for (const seg of target.split("/").reverse()) queue.push(seg);
    }
    if (current.includes("\ufffd") || (requireDir && ops.lstat(current)?.isFile === true))
      deferNow("unknown probe identity");
    return current;
  } catch (error) {
    if (deferralReason(error) !== undefined) throw error;
    return deferNow("unknown probe identity");
  }
}

type SettledOutcome =
  | { readonly kind: "verified"; readonly result: ProbeRecord }
  | { readonly kind: "unverified"; readonly text: string };

type LeaderState = {
  readonly pid: string;
  readonly kind: string;
  readonly live: boolean;
  readonly open: string | undefined;
  digest: string | undefined;
  digestRead: boolean;
  settled: SettledOutcome | undefined;
};

type AliasRegistration = {
  readonly pid: string;
  readonly kind: string;
  readonly key: string;
  readonly cfg: h.ProbeRecord;
  readonly live: boolean;
  readonly accountOpen: string | undefined;
  readonly verifyIdentity: () => string;
  readonly run: () => ProbeSample;
};

type AliasCoordinatorOptions = {
  readonly assetsPath: string;
  readonly supplied: boolean;
  readonly fresh: boolean;
  readonly tokenDigest: (open: string) => string | undefined;
};

function cloneValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return (value as unknown[]).map(cloneValue);
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cloneValue(v)]));
}

// Pre-5b coexistence: defer before any effect. Post-5b: switch to refuseInput (exitCode 1).
function deferOverlap(firstPid: string, secondPid: string, assetsPath: string): never {
  return deferNow(
    `overlapping probe accounts (${firstPid}, ${secondPid}): fix account config in ${assetsPath} or pass --provider ${firstPid}`,
  );
}

function recordSettled(leader: LeaderState, sample: ProbeSample): void {
  if (sample.kind === "verified") leader.settled = { kind: "verified", result: sample.result };
  else if (sample.kind === "unverified") leader.settled = { kind: "unverified", text: sample.text };
}

function replayFor(leader: LeaderState, pid: string, cfg: h.ProbeRecord): ProbeSample {
  const settled = leader.settled;
  if (settled === undefined) deferNow("missing reused probe result");
  if (settled.kind === "verified")
    return { kind: "verified", pid, cfg, result: cloneValue(settled.result) as ProbeRecord };
  return { kind: "unverified", pid, text: settled.text };
}

type AliasCoordinator = {
  readonly register: (entry: AliasRegistration) => { readonly run: () => ProbeSample } | undefined;
};

export function createAliasCoordinator(opts: AliasCoordinatorOptions): AliasCoordinator {
  const leaders = new Map<string, LeaderState>();

  const readLeaderDigest = (leader: LeaderState): string | undefined => {
    if (!leader.digestRead) {
      leader.digest = leader.open === undefined ? undefined : opts.tokenDigest(leader.open);
      leader.digestRead = true;
    }
    return leader.digest;
  };

  const liveRun = (entry: AliasRegistration, leader: LeaderState, expectedDigest?: string) => {
    return (): ProbeSample => {
      if (entry.verifyIdentity() !== entry.key) deferNow("probe account changed");
      if (expectedDigest !== undefined && entry.accountOpen !== undefined) {
        if (opts.tokenDigest(entry.accountOpen) !== expectedDigest)
          deferNow("probe account changed");
      }
      // Marked before the request: from here the write guard bars Python and a second sampler.
      markWrite();
      const sample = entry.run();
      recordSettled(leader, sample);
      return sample;
    };
  };

  const canProveReuse = (entry: AliasRegistration, leader: LeaderState): string | undefined => {
    if (entry.kind === "antigravity") return "ok";
    if (entry.kind !== "claude" || entry.accountOpen === undefined) return undefined;
    const prevDigest = readLeaderDigest(leader);
    const curDigest = opts.tokenDigest(entry.accountOpen);
    if (prevDigest === undefined || curDigest === undefined || prevDigest !== curDigest)
      deferOverlap(leader.pid, entry.pid, opts.assetsPath);
    return prevDigest;
  };

  return {
    /** Classifies a reserved target as leader, ordered independent call, safe reuse, or pre-effect defer. */
    register(entry: AliasRegistration): { readonly run: () => ProbeSample } | undefined {
      const leader = leaders.get(entry.key);
      if (leader === undefined) {
        const digest =
          entry.kind === "claude" && entry.accountOpen !== undefined
            ? opts.tokenDigest(entry.accountOpen)
            : undefined;
        const state: LeaderState = {
          pid: entry.pid,
          kind: entry.kind,
          live: entry.live,
          open: entry.accountOpen,
          digest,
          digestRead: entry.kind === "claude" && entry.accountOpen !== undefined,
          settled: undefined,
        };
        leaders.set(entry.key, state);
        if (!entry.live) return undefined;
        return { run: liveRun(entry, state, digest) };
      }

      // Injected doubles have opaque side effects/state: keep ordered per-target evaluation.
      if (opts.supplied) return entry.live ? { run: liveRun(entry, leader) } : undefined;

      if (leader.live !== entry.live) deferOverlap(leader.pid, entry.pid, opts.assetsPath);

      if (!entry.live) {
        if (entry.kind === "claude" && entry.accountOpen !== undefined) {
          const prevDigest = readLeaderDigest(leader);
          const curDigest = opts.tokenDigest(entry.accountOpen);
          if (prevDigest !== curDigest) deferOverlap(leader.pid, entry.pid, opts.assetsPath);
        }
        return undefined;
      }

      const proof = canProveReuse(entry, leader);
      if (proof === undefined) deferOverlap(leader.pid, entry.pid, opts.assetsPath);

      // Under --fresh, keep ordered live evaluation so cache bypass is explicit
      // (while readCache still enforces any 429 cooldown written by target 1).
      if (entry.kind === "claude" && opts.fresh) {
        return { run: liveRun(entry, leader, proof) };
      }

      const expectedDigest = entry.kind === "claude" ? proof : undefined;
      return {
        run: () => {
          if (entry.verifyIdentity() !== entry.key) deferNow("probe account changed");
          if (expectedDigest !== undefined && entry.accountOpen !== undefined) {
            if (opts.tokenDigest(entry.accountOpen) !== expectedDigest)
              deferNow("probe account changed");
          }
          return replayFor(leader, entry.pid, entry.cfg);
        },
      };
    },
  };
}
