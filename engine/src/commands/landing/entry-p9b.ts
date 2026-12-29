// Slice B7a P9b public entrypoint: real Node land-check compositor ports & CLI wiring (Part of #617).
import { spawnUtf8Exec } from "../../core/entry.ts";
import * as rh from "../review/node-round-helpers.ts";
import { helpText } from "../shared/help.ts";
import { parseLandCheck } from "../shared/namespace.ts";
import * as p8 from "./entry-p8.ts";
import { optStr } from "./entry.ts";
import * as f from "./forge/entry.ts";
import { nodeCompositorPorts, type NodeCompositorOptions } from "./node-compositor.ts";
import * as nf from "./node-facts.ts";

export * from "./node-compositor.ts";
export { missingTarget, nodePolicyFacts, nodePreflightFacts } from "./node-facts.ts";
export { nodeReadJson, nodeTargetReader } from "./node-facts.ts";
export type { NodePolicyFactsOptions, NodePreflightFactsOptions } from "./node-facts.ts";
export type { NodeGhOptions, NodeLandingEnv } from "./entry-p9a.ts";

type Env = nf.p9a.NodeLandingEnv;
export type LandCheckCmdOptions = Omit<Env, "out"> &
  Partial<{ home: string; closing: f.ClosingPorts; private: Record<string, unknown> }>;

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
  const p = parseLandCheck(lead ? argv : ["land-check", ...argv], { cwd: opts.cwd, home });
  if (p.status !== "ok") return p;
  const lines: string[] = [];
  const co: NodeCompositorOptions = { lockMeter: observation?.meter };
  if (opts.closing) co.closing = opts.closing;
  const env: Env = Object.assign({}, opts, { out: (l: string) => void lines.push(l) });
  const replay = nf.replayObjects(opts.exec ?? spawnUtf8Exec);
  const ports = nodeCompositorPorts(Object.assign(env, { exec: replay.exec }), co);
  try {
    rh.checkInlineAvailable(optStr(p.namespace, "available") ?? "");
    const invalid = nf.offersAssetsError(p.namespace, env);
    if (invalid !== undefined) return invalid;
    const exitCode = p8.landCheckCmd({ ...p.namespace, ...opts.private }, ports, (a) =>
      p8.planDiscovery(a, ports, (root) => nf.nodeCheckoutGit(env, root)),
    );
    return { status: "handled", exitCode, stdout: lines.map((l) => `${l}\n`).join(""), stderr: "" };
  } catch (e) {
    const timeout = f.reviewsLockTimeoutResult(e);
    if (timeout !== undefined) {
      if (observation !== undefined) observation.timedOut = true;
      return { ...timeout };
    }
    const why = e instanceof rh.Defer ? e.message : rh.deferralReason(e);
    if (why !== undefined) return { status: "defer", reason: why };
    throw e;
  } finally {
    replay.close();
  }
}
