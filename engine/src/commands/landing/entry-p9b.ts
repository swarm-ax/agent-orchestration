// Slice B7a P9b public entrypoint: real Node land-check compositor ports & CLI wiring (Part of #617).
import { spawnUtf8Exec, type Exec } from "../../core/entry.ts";
import { clearArchiveMemo } from "../../host/ledger-cache.ts";
import * as rh from "../review/node-round-helpers.ts";
import { helpText } from "../shared/help.ts";
import { parseLandCheck } from "../shared/namespace.ts";
import * as p8 from "./entry-p8.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";
import { nodeCompositorPorts, type NodeCompositorOptions } from "./node-compositor.ts";
import * as nf from "./node-facts.ts";

export * from "./node-compositor.ts";
export { precheckLandBeforeWrite } from "./precheck-land.ts";
export { missingTarget, nodePolicyFacts, nodePreflightFacts } from "./node-facts.ts";
export { nodeReadJson, nodeTargetReader } from "./node-facts.ts";
export type { NodePolicyFactsOptions, NodePreflightFactsOptions } from "./node-facts.ts";
export type { NodeGhOptions, NodeLandingEnv } from "./entry-p9a.ts";

type Env = nf.p9a.NodeLandingEnv;
export type LandCheckCmdOptions = Omit<Env, "out"> &
  Partial<{ home: string; closing: f.ClosingPorts; private: Record<string, unknown> }>;

// Cleanup is part of the answer. A router may retry an uncaught handler error in Python.
function withReplay<T>(
  opts: LandCheckCmdOptions,
  co: NodeCompositorOptions,
  run: (exec: Exec) => T,
  fail: (message: string) => T,
): T {
  const effects = { locked: false };
  co.locked = () => {
    effects.locked = true;
  };
  const unsavedCi: f.UnsavedCi = { texts: new Map(), saves: [] };
  co.unsavedCi = unsavedCi;
  const replay = nf.replayObjects(opts.exec ?? spawnUtf8Exec);
  let result: T;
  try {
    result = run(replay.exec);
  } catch (error) {
    try {
      replay.close();
    } catch (cleanup) {
      return fail(String(cleanup));
    }
    if (effects.locked && rh.deferralReason(error) !== undefined)
      return fail("landing could not finish after locking; check the ledger and rerun land-check");
    throw error;
  }
  f.saveCiAdvisories(unsavedCi);
  try {
    replay.close();
  } catch (cleanup) {
    return fail(String(cleanup));
  }
  return result;
}

/** Runs `land-check` in-process over a pre-built namespace (used by `review-round --land`). */
export function landCheckNamespace(
  landArgs: Record<string, unknown>,
  opts: LandCheckCmdOptions,
  print: (line: string) => void,
  observation?: { meter?: f.LockMeter | undefined },
): { readonly rc: number; readonly lastReason: string | undefined } {
  clearArchiveMemo();
  // The native one-call namespace can lose the gate reason across its staged copies.
  const gate: { reason: string | null } = { reason: null };
  const co: NodeCompositorOptions = {
    lockMeter: observation?.meter,
    reportReason: (reason) => {
      gate.reason = reason;
    },
  };
  if (opts.closing) co.closing = opts.closing;
  const env: Env = Object.assign({}, opts, { out: print });
  const landed = withReplay(
    opts,
    co,
    (exec) => {
      const ports = nodeCompositorPorts(Object.assign(env, { exec }), co);
      rh.checkInlineAvailable(ld.optStr(landArgs, "available") ?? "");
      const invalid = nf.offersAssetsError(landArgs, env);
      if (invalid !== undefined) {
        for (const line of invalid.stdout.split("\n")) if (line !== "") print(line);
        return { rc: invalid.exitCode, lastReason: undefined };
      }
      const rc = p8.landCheckCmd(landArgs, ports, (a) =>
        p8.planDiscovery(a, ports, (root) => nf.nodeCheckoutGit(env, root)),
      );
      const reason =
        landArgs["_last_hold_reason"] ??
        (rc === 3 && gate.reason === "review-required" ? gate.reason : null);
      return { rc, lastReason: typeof reason === "string" && reason !== "" ? reason : undefined };
    },
    (message) => {
      print("action: " + message);
      return { rc: 1, lastReason: "landing-check" };
    },
  );
  // Python keeps this range on the landing's own namespace, not on the review's.
  nf.p9a.recordForgeRange(undefined);
  return landed;
}

/** A plain answer would skip the receipt of the key. argparse also takes a prefix such as
 * `--idempotency` for it. */
function parseUnkeyed(
  ...args: Parameters<typeof parseLandCheck>
): ReturnType<typeof parseLandCheck> {
  const parsed = parseLandCheck(...args);
  return parsed.status === "ok" && "idempotency_key" in parsed.namespace
    ? { status: "defer", reason: "--idempotency-key" }
    : parsed;
}

export function landCheckCmd(
  argv: readonly string[],
  opts: LandCheckCmdOptions,
  observation?: { meter?: f.LockMeter | undefined; timedOut: boolean },
): Exclude<ReturnType<typeof parseLandCheck>, { status: "ok" }> {
  const a0 = argv[0] ?? "";
  const lead = a0 === "land-check" || a0 === "--harness" || a0.startsWith("--harness=");
  const help = helpText("land-check", a0 === "land-check" ? argv.slice(1) : argv, opts.env);
  if (help !== undefined) return { status: "handled", exitCode: 0, stdout: help, stderr: "" };
  // A plain answer would skip the key's receipt, and `--status` answers before any input is read.
  if (argv.some((arg) => arg === "--idempotency-key" || arg.startsWith("--idempotency-key=")))
    return { status: "defer", reason: "--idempotency-key" };
  const home = opts.home ?? opts.env["HOME"];
  const p = parseUnkeyed(lead ? argv : ["land-check", ...argv], { cwd: opts.cwd, home });
  if (p.status !== "ok") return p;
  const lines: string[] = [];
  const co: NodeCompositorOptions = {
    lockMeter: observation?.meter,
    onLockTimeout: () => {
      if (observation !== undefined) observation.timedOut = true;
    },
  };
  if (opts.closing) co.closing = opts.closing;
  try {
    return withReplay<Exclude<ReturnType<typeof parseLandCheck>, { status: "ok" }>>(
      opts,
      co,
      (exec) => {
        const offered = ld.expandAvailable(p.namespace, "land-check", {
          cwd: opts.cwd,
          env: opts.env,
        });
        if ("status" in offered) return offered;
        const out = (l: string) => void lines.push(l);
        const env: Env = Object.assign({}, opts, { env: offered.env, out, exec });
        const ports = nodeCompositorPorts(env, co);
        const invalid = nf.offersAssetsError(p.namespace, env);
        if (invalid !== undefined) return invalid;
        const exitCode = p8.landCheckCmd({ ...p.namespace, ...opts.private }, ports, (a) =>
          p8.planDiscovery(a, ports, (root) => nf.nodeCheckoutGit(env, root)),
        );
        return {
          status: "handled",
          exitCode,
          stdout: lines.map((l) => `${l}\n`).join(""),
          stderr: "",
        };
      },
      (message) => ({
        status: "handled",
        exitCode: 1,
        stdout: "action: " + message + "\n",
        stderr: "",
      }),
    );
  } catch (e) {
    const timeout = f.reviewsLockTimeoutResult(e);
    if (timeout !== undefined) {
      if (observation !== undefined) observation.timedOut = true;
      return { ...timeout };
    }
    const why = e instanceof rh.Defer ? e.message : rh.deferralReason(e);
    if (why !== undefined) return { status: "defer", reason: why };
    throw e;
  }
}
