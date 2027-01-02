import { shellQuote } from "../../commands-dispatch/pycompat.ts";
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
  | {
      readonly kind: "verified";
      readonly result: ProbeRecord;
      readonly windowKeyOrders?: readonly (readonly string[])[];
    }
  | { readonly kind: "unverified"; readonly text: string };

type LeaderState = {
  readonly pid: string;
  readonly kind: string;
  readonly live: boolean;
  readonly isPublicClaude: boolean;
  readonly tokenDigest: string | undefined;
  readonly effectiveKey: string | undefined;
  settled: SettledOutcome | undefined;
};

type AliasRegistration = {
  readonly pid: string;
  readonly kind: string;
  readonly key: string;
  readonly cfg: h.ProbeRecord;
  readonly live: boolean;
  readonly isPublicClaude: boolean;
  readonly tokenDigest: string | undefined;
  readonly verifyToken: (() => string | undefined) | undefined;
  readonly effectiveKey: string | undefined;
  readonly verifyIdentity: () => string;
  readonly run: () => ProbeSample;
};

type AliasCoordinatorOptions = {
  readonly assetsPath: string;
  readonly supplied: boolean;
};

type AliasCoordinator = {
  readonly register: (entry: AliasRegistration) => { readonly run: () => ProbeSample } | undefined;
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
    `overlapping probe accounts (${firstPid}, ${secondPid}): fix account config in ${shellQuote(assetsPath)} or pass --provider ${shellQuote(firstPid)}`,
  );
}

export function formatPrepDefer(
  reason: string,
  pid: string,
  assetsPath: string,
  otherPid?: string,
  conflictingPid?: string,
): string {
  if (
    reason !== "unknown probe identity" &&
    reason !== "unknown probe account" &&
    !reason.startsWith("Claude usage cache")
  )
    return reason;
  const targets =
    conflictingPid !== undefined && conflictingPid !== pid ? `${pid}, ${conflictingPid}` : pid;
  const isolate =
    otherPid !== undefined && otherPid !== pid
      ? ` or isolate with --provider ${shellQuote(otherPid)}`
      : "";
  return `${reason} (${targets}: fix account config for ${shellQuote(pid)} in ${shellQuote(assetsPath)}${isolate})`;
}

function recordSettled(leader: LeaderState, sample: ProbeSample): void {
  if (sample.kind === "verified")
    leader.settled = {
      kind: "verified",
      result: sample.result,
      ...(sample.windowKeyOrders === undefined ? {} : { windowKeyOrders: sample.windowKeyOrders }),
    };
  else if (sample.kind === "unverified") leader.settled = { kind: "unverified", text: sample.text };
}

function replayFor(leader: LeaderState, pid: string, cfg: h.ProbeRecord): ProbeSample {
  const settled = leader.settled;
  if (settled === undefined) deferNow("missing reused probe result");
  if (settled.kind === "verified")
    return {
      kind: "verified",
      pid,
      cfg,
      result: cloneValue(settled.result) as ProbeRecord,
      ...(settled.windowKeyOrders === undefined
        ? {}
        : { windowKeyOrders: settled.windowKeyOrders }),
    };
  return { kind: "unverified", pid, text: settled.text };
}

function verifyBoundAccount(entry: AliasRegistration): void {
  if (entry.verifyIdentity() !== entry.key) deferNow("probe account changed");
  if (entry.verifyToken !== undefined && entry.verifyToken() !== entry.tokenDigest)
    deferNow("probe account changed");
}

function liveRun(entry: AliasRegistration, leader: LeaderState): () => ProbeSample {
  return () => {
    verifyBoundAccount(entry);
    // Marked before the request: from here the write guard bars Python and a second sampler.
    markWrite();
    const sample = entry.run();
    // Re-verify after the request settles so a mid-request credential rotation or symlink retarget
    // never publishes the old account's reading to assets.yaml.
    verifyBoundAccount(entry);
    recordSettled(leader, sample);
    return sample;
  };
}

export function createAliasCoordinator(opts: AliasCoordinatorOptions): AliasCoordinator {
  const leaders = new Map<string, LeaderState>();

  return {
    /** Classifies a reserved target as leader, ordered independent call, safe reuse, or pre-effect defer. */
    register(entry: AliasRegistration): { readonly run: () => ProbeSample } | undefined {
      const leader = leaders.get(entry.key);
      if (leader === undefined) {
        const state: LeaderState = {
          pid: entry.pid,
          kind: entry.kind,
          live: entry.live,
          isPublicClaude: entry.isPublicClaude,
          tokenDigest: entry.tokenDigest,
          effectiveKey: entry.effectiveKey,
          settled: undefined,
        };
        leaders.set(entry.key, state);
        if (!entry.live) return undefined;
        return { run: liveRun(entry, state) };
      }

      // Injected doubles have opaque side effects/state: keep ordered per-target evaluation.
      if (opts.supplied) return entry.live ? { run: liveRun(entry, leader) } : undefined;

      if (leader.live !== entry.live) deferOverlap(leader.pid, entry.pid, opts.assetsPath);

      if (entry.isPublicClaude) {
        if (leader.tokenDigest !== entry.tokenDigest)
          deferOverlap(leader.pid, entry.pid, opts.assetsPath);
        if (!entry.live) {
          return {
            run: () => {
              verifyBoundAccount(entry);
              const sample = entry.run();
              verifyBoundAccount(entry);
              return sample;
            },
          };
        }
        if (leader.tokenDigest === undefined || entry.tokenDigest === undefined)
          deferOverlap(leader.pid, entry.pid, opts.assetsPath);
        // Delegate Claude reuse to prepareClaude's pre-dispatch cache/cooldown check so TTL=0,
        // transient 5xx responses, --fresh, and failed optional cache writes are never blindly replayed.
        return { run: liveRun(entry, leader) };
      }

      if (entry.kind === "antigravity") {
        if (entry.effectiveKey === undefined || entry.effectiveKey !== leader.effectiveKey)
          return { run: liveRun(entry, leader) };
        return {
          run: () => {
            verifyBoundAccount(entry);
            return replayFor(leader, entry.pid, entry.cfg);
          },
        };
      }

      return deferOverlap(leader.pid, entry.pid, opts.assetsPath);
    },
  };
}
