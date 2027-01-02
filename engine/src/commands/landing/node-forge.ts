// B7a P9a: Node GhContext, F1 gh retry, minimal IdentityRouter, LandingAdapter, LocalGit (#617).

import { preference, preferenceBoolean, spawnUtf8Exec } from "../../core/entry.ts";
import type { Exec, ExecOutcome, ExecRequest } from "../../core/git-exec.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { readRegularFile } from "../../regular-file.ts";
import { foreseeing, markForge, orLikely } from "../../slice-router/wrote.ts";
import { Defer } from "../review/report-text.ts";
import type * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";

export type Env = Readonly<Record<string, string | undefined>>;
export type NodeGhOptions = { readonly cwd: string; readonly env: Env } & Partial<{
  readonly exec: Exec;
  readonly clock: f.Clock;
  readonly probe: f.GhContext["probe"];
  readonly plain: f.GhContext["plain"];
  readonly onGhLaunch: (req: ExecRequest, outcome: ExecOutcome) => void;
  readonly declared: (reason: string) => void;
}>;
export type NodeLandingEnv = NodeGhOptions & { readonly out: (line: string) => void } & Partial<{
    readonly assets: YamlMap;
    readonly sleep: (seconds: number) => void;
    readonly gitDeadline: () => number | null;
  }>;

const PAUSE = new Int32Array(new SharedArrayBuffer(4));

export const nodeClock = (o?: Pick<NodeLandingEnv, "clock" | "sleep">): f.SleepClock => ({
  monotonic: () => (o?.clock ? o.clock.monotonic() : performance.now() / 1000),
  sleep: (s) =>
    o?.sleep ? o.sleep(s) : void Atomics.wait(PAUSE, 0, 0, Math.max(0, Math.ceil(s * 1000))),
});

/** Minimal `IdentityRouter` core (§4 row 4: no `evidence_store`, no heavy identity layer). */
export function minimalIdentityRouter(
  assets: YamlMap,
  proj: string | null = null,
  unnamed?: () => string | null,
): ld.IdentityRouter {
  const tr = preference(assets, "review.repo_transfers");
  const emptyMap = tr instanceof Map && tr.size === 0;
  if (tr !== undefined && tr !== null && !emptyMap)
    throw new Defer("preferences.review.repo_transfers requires Python");
  const b: ReturnType<ld.IdentityRouter["bundle"]> =
    proj !== null && proj !== "" ? { resolvedProject: proj, labelConflict: false } : null;
  return {
    admissionHold: (repo) => (repo === null && unnamed ? unnamed() : null),
    bundle: () => b,
  };
}

/** Real Node `GhContext`; `onGhLaunch` fires strictly after `exec` launches `gh`. */
export function nodeGhContext(o: NodeGhOptions): f.GhContext {
  const base = o.exec ?? spawnUtf8Exec;
  const env = Object.fromEntries(
    Object.entries(o.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
  const exec: Exec = (r) => {
    const out = base(r);
    if (r.file === "gh") o.onGhLaunch?.(r, out);
    return out;
  };
  return {
    exec,
    clock: o.clock ?? { ...nodeClock() },
    probe: o.probe ?? f.probeGh,
    plain: o.plain ?? f.plainFile,
    cwd: o.cwd,
    env,
  };
}

/** The `GhContext` of a landing, whose first process finds the key of a keyed call reserved. */
export function landingGhContext(o: NodeGhOptions): f.GhContext {
  const gh = nodeGhContext(o);
  const exec: Exec = (request) => {
    markForge();
    return gh.exec(request);
  };
  return { ...gh, exec };
}

/** F1: post-launch `gh` Defer holds as `LandingRetry(unread("gh"))` (G3.5); pre-launch & post-mutate keep Defer. */
export function runWithGhRetry<T>(
  o: NodeGhOptions,
  work: (gh: f.GhContext, mark: () => void) => T,
): T {
  let [launched, mutated] = [false, false];
  const gh = landingGhContext({
    ...o,
    onGhLaunch: (r, out) => {
      launched = true;
      o.onGhLaunch?.(r, out);
    },
  });
  try {
    return work(gh, () => void (mutated = true));
  } catch (e) {
    if (!(e instanceof Defer) || !launched || mutated) throw e;
    o.declared?.(e.message);
    throw new f.LandingRetry(f.unread("gh"));
  }
}

export const nodeForgePorts = (o: NodeGhOptions, gh: f.GhContext): f.ForgePorts => ({
  gh,
  home: o.env["HOME"],
  readFile: (p) => {
    try {
      return readRegularFile(f.pyJoin(o.cwd, p));
    } catch (e) {
      throw new f.PyOSError(e instanceof Error ? e.message : String(e));
    }
  },
});

export const nodeForgeCall = (
  o: NodeLandingEnv,
  a: ld.LandArgs,
  op: string,
  cur: f.PyObject | null,
  co: f.ForgeCallOptions & { readonly likely?: () => f.PyObject | undefined } = {},
): f.PyJson => {
  const ask = () =>
    runWithGhRetry({ ...o }, (gh, mark) => {
      const allow = preferenceBoolean(
        o.assets ?? new Map(),
        "landing.allow_all_skipped_required_checks",
        false,
      );
      const {
        attestation,
        mergeQueueChecks,
        recoverQueue,
        pendingChecks,
        timeout,
        deadline,
        verifyBase,
        beforeMutate,
      } = co;
      const w: f.ForgeCallOptions = {
        attestation,
        mergeQueueChecks,
        ...(recoverQueue === undefined ? {} : { recoverQueue }),
        ...(pendingChecks === undefined ? {} : { pendingChecks }),
        timeout,
        deadline,
        allowAllSkippedRequiredChecks: allow,
        verifyBase,
        beforeMutate: beforeMutate
          ? () => {
              mark();
              beforeMutate();
            }
          : undefined,
      };
      // Executable adapters expose pending and failed checks. Only GitHub has a rollup.
      return f.landingForgeCall(nodeForgePorts({ ...o }, gh), a, op, cur, w);
    });
  return orLikely(ask, () => co.likely?.());
};

/** While a review round with `--land` is rehearsed: defers for an adapter that only Python starts. */
export function foreseeForge(o: NodeLandingEnv, a: ld.LandArgs): void {
  if (foreseeing()) nodeForgeCall(o, a, "read", null, { likely: () => new Map() });
}

export function nodeLandingAdapter(o: NodeLandingEnv, a: ld.LandArgs): ld.LandingAdapter {
  const mk = (gh: f.GhContext) => f.landingAdapter(nodeForgePorts({ ...o }, gh), a);
  return {
    read: (t, att) => runWithGhRetry({ ...o }, (gh) => mk(gh).read(t, att)),
    queue: (i, br) => {
      try {
        const ask = () => runWithGhRetry({ ...o }, (gh) => mk(gh).queue(i, br));
        // Without an answer the rehearsal would hold here, before what the ledger decides.
        return orLikely(ask, () => true);
      } catch (e) {
        if (e instanceof f.LandingRetry) return null;
        throw e;
      }
    },
    queueRecovery: (i, br) => mk(nodeGhContext({ ...o })).queueRecovery(i, br),
  };
}

export const nodeLocalGit = (o: NodeLandingEnv): f.LocalGitPorts => ({
  exec: o.exec ?? spawnUtf8Exec,
  env: o.env,
  clock: () => nodeClock({ ...o }).monotonic(),
  get gitDeadline() {
    return o.gitDeadline?.() ?? null;
  },
});
