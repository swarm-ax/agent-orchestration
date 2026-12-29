// Slice B7a P9b public entrypoint: real Node land-check compositor ports & CLI wiring (Part of #617).
import { spawnUtf8Exec, type Exec } from "../../core/entry.ts";
import * as rh from "../review/node-round-helpers.ts";
import { helpText } from "../shared/help.ts";
import { parseLandCheck } from "../shared/namespace.ts";
import * as p8 from "./entry-p8.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";
import { nodeCompositorPorts, type NodeCompositorOptions } from "./node-compositor.ts";
import * as nf from "./node-facts.ts";
import * as nr from "./node-reviews.ts";

export * from "./node-compositor.ts";
export { missingTarget, nodePolicyFacts, nodePreflightFacts } from "./node-facts.ts";
export { nodeReadJson, nodeTargetReader } from "./node-facts.ts";
export type { NodePolicyFactsOptions, NodePreflightFactsOptions } from "./node-facts.ts";
export type { NodeGhOptions, NodeLandingEnv } from "./entry-p9a.ts";

type Env = nf.p9a.NodeLandingEnv;
export type LandCheckCmdOptions = Omit<Env, "out"> &
  Partial<{ home: string; closing: f.ClosingPorts; private: Record<string, unknown> }>;

function sameLandRef(
  rawRef: unknown,
  ref: string,
  targetKey: string | null,
  targetNum: string | null,
) {
  if (typeof rawRef !== "string") return false;
  if (rawRef === ref || (targetKey !== null && nr.ledgerRefKey(rawRef) === targetKey)) return true;
  return targetNum !== null && ld.prNum(rawRef) === targetNum;
}

type LedgerEntryMap = ReturnType<typeof nr.readLedger>[number][1];

function checkPriorReviewRow(
  raw: LedgerEntryMap,
  ref: string,
  base: string | undefined,
  head: string | undefined,
): void {
  const rowRef = raw.get("ref");
  const rowBase = raw.get("base");
  if (rowRef !== ref || !rh.isStr(rowBase) || raw.get("dirty") !== false)
    rh.defer("alt-unbound-dirty");
  for (const field of nr.deferredFields) if (raw.has(field)) rh.defer("review " + field);
  const cross =
    rowBase !== base ||
    raw.get("head") !== head ||
    rh.isStr(raw.get("delta_from")) ||
    raw.has("resolves");
  if (cross && !rh.isStr(raw.get("run_id"))) rh.defer("cross-range");
}

function precheckPriorLedgerRows(
  path: string,
  ref: string,
  record: Readonly<Record<string, unknown>>,
): void {
  const targetKey = nr.ledgerRefKey(ref);
  const parsedRef = ld.parseForgeItem(ref);
  const targetNum = ld.prNum(parsedRef?.itemId ?? ref);
  const base = typeof record.base === "string" ? record.base : undefined;
  const head = typeof record.head === "string" ? record.head : undefined;
  let entries: ReturnType<typeof nr.readLedger>;
  try {
    entries = nr.readLedger(path);
  } catch {
    return;
  }
  for (const [, raw] of entries) {
    const event = raw.get("event");
    if (event === "identity-correction" && !rh.withoutPython()) rh.defer("identity-correction");
    if (rh.isTelemetry(event) || event === "friction") continue;
    const rowRef = raw.get("ref");
    if (!sameLandRef(rowRef, ref, targetKey, targetNum)) continue;
    if (event === "review-cap" && rowRef !== ref) rh.defer("review-cap label");
    if (event === "scope") rh.defer("scope event");
    if (
      (event === "implementation" || event === "select") &&
      (parsedRef === undefined || rowRef !== ref)
    )
      rh.defer("scope event");
    if (event === "review-round") checkPriorReviewRow(raw, ref, base, head);
  }
}

/** Pre-write guard for `review-round --land`: defers known `land-check` deferrals before any row is written. */
export function precheckLandBeforeWrite(
  ctx: {
    readonly a: Readonly<Record<string, unknown>>;
    readonly path: string;
    readonly repoDir: string;
    readonly ref: string;
    readonly record: Readonly<Record<string, unknown>>;
    readonly assets: rh.RoundAssets["map"];
  },
  opts: Pick<LandCheckCmdOptions, "env">,
): void {
  const { a, path, repoDir, ref, record, assets } = ctx;
  if (a.merge_from !== undefined && a.merge_from !== null) rh.defer("review scope");
  for (const field of nr.deferredFields)
    if (Object.hasOwn(record, field)) rh.defer("review " + field);
  if (rh.isSet(a.rebase_from)) rh.defer("--rebase-from --land");
  if (rh.isSet(a.delta_from) || rh.isStr(record.delta_from)) rh.defer("--delta-from --land");
  if (ld.optStr(a, "current_harness") !== undefined) rh.defer("--harness");
  rh.checkInlineAvailable(ld.optStr(a, "available") ?? "");
  if (rh.preference(assets, "review.chain_plan") === "advisory") rh.defer("chain_plan advisory");
  const rawTarget = ld.optStr(a, "target");
  const parsed = ld.parseForgeItem(ref);
  const target = (
    rawTarget !== undefined && rawTarget !== "" ? rawTarget : parsed ? ld.forgeRef(parsed) : ""
  ).toLowerCase();
  if (target.startsWith("https:-") || target.startsWith("http:-")) rh.defer("flattened target");
  nf.checkGlobalPools(assets, ld.optStr(a, "available"));
  nr.watchInputs(repoDir, [], opts.env, true)();
  precheckPriorLedgerRows(path, ref, record);
}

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
  return withReplay(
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
  const p = parseLandCheck(lead ? argv : ["land-check", ...argv], { cwd: opts.cwd, home });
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
