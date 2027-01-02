/**
 * The gate commands of a keyed CLI call (#618 B2c). A stored success stands only while the gate
 * would still pass: `orch_review_cap.revalidate_key` and `orch_landing_once.revalidate_settled`.
 * Whatever is not proven here defers, and Python reads the same receipt.
 */
import { landCheckCmd, type NodeLandingEnv } from "../commands/landing/entry-p9b.ts";
import * as facts from "../commands/landing/node-facts.ts";
import { forge as f } from "../commands/review/node-round-io.ts";
import { parseGate, parseScope } from "../commands/shared/namespace.ts";
import { detectDiscoveryHarness } from "../host/discovery.ts";
import { opaqueArgument } from "../host/text.ts";
import { askNewKey, type KeyedGate, type KeyedRun } from "../rpc-idempotency.ts";
import { given, scopeStoreInCheckout, stands } from "./keyed-stands.ts";
import { recordedOutputs, rehearse, resetWrite, withBeforeWrite, writeTargets } from "./wrote.ts";

type Ns = Readonly<Record<string, unknown>>;
type Caller = Parameters<KeyedRun>[2];
type Revalidate = NonNullable<KeyedGate["revalidate"]>;

export const keyedGates: ReadonlySet<string> = new Set(
  "select dispatch-check review-round land-check scope".split(" "),
);
/** A first run with these reads or changes a forge, or clears a follow-up: Python's. */
const FORGE = "adapter forge_state operation receipt write_receipt clear_followup".split(" ");

/** Whether the discovery bridge would hand Python a harness these arguments do not show. */
function hiddenHarness({ available, current_harness: harness }: Ns, { env }: Caller): boolean {
  if (!given(available) || !available.startsWith("@") || given(harness)) return false;
  const set = (env.AGENT_ORCHESTRATION_HARNESS ?? "").trim() !== "";
  return !set && detectDiscoveryHarness(env) !== "t3";
}

/** Whether the receipt store has no part in this answer: a defer, or arguments argparse refuses before
 * Python looks at the key. */
export const unkeyed = (answer: ReturnType<KeyedRun> | undefined): boolean =>
  answer !== undefined &&
  (answer.status === "defer" || (answer.exitCode === 2 && answer.stderr.startsWith("usage: ")));

/** The first run, behind the reservation its first write publishes. */
function first(work: () => ReturnType<KeyedRun>, ledger: string): ReturnType<KeyedGate["run"]> {
  resetWrite();
  try {
    const answer = work();
    if (answer.status === "defer" || unkeyed(answer)) return undefined;
    const { exitCode: status, stderr } = answer;
    const wrote = writeTargets().filter((path) => !path.endsWith(".lock.sqlite"));
    const own = (path: string) => path === ledger || path.startsWith(ledger + ".archive-");
    // A host id is marked before the race for it is decided, and only its creator records it.
    const lost = (path: string) => path.endsWith("/host-id") && !recordedOutputs().includes(path);
    return {
      result: { status, stdout: status === 0 ? answer.stdout : askNewKey(answer.stdout), stderr },
      streams: wrote.some(own) ? [ledger] : [],
      // As in Python, only a gate index may be gone at a later replay.
      files: wrote
        .filter((path) => !own(path) && !lost(path))
        .sort()
        .map((path) => ({ path, transient: path === ledger + ".gates.json" })),
    };
  } finally {
    resetWrite();
  }
}

/** The land-check decision again, recording nothing, or the settled effect against the live range. */
function landing(argv: readonly string[], ns: Ns, caller: Caller): Revalidate {
  return (previous, range) => {
    const approvedRange =
      range === undefined ? undefined : f.toPy(range as Parameters<typeof f.toPy>[0]);
    if (given(ns.operation)) {
      if (range === undefined) return previous;
      const env: NodeLandingEnv = { cwd: caller.cwd, env: caller.env, out: () => undefined };
      const a: Record<string, unknown> =
        approvedRange === undefined ? { ...ns } : { ...ns, _approved_range: approvedRange };
      const ports = facts.p9a.nodeAdmissionPorts(env, a, { decided: "", read: () => "" });
      return f.revalidateSettled(ports, a, previous);
    }
    if (given(ns.clear_followup)) return previous;
    const seen = landCheckCmd(["land-check", ...argv], {
      cwd: caller.cwd,
      env: caller.env,
      private:
        approvedRange === undefined
          ? { _revalidate_only: true }
          : { _approved_range: approvedRange, _revalidate_only: true },
    });
    if (seen.status === "defer") return undefined;
    const { exitCode: status, stdout, stderr } = seen;
    return status === 0 ? previous : { status, stdout: askNewKey(stdout), stderr };
  };
}

/** `undefined` when these arguments have no `vars(args)` here. */
export function gateCall(
  command: string,
  argv: readonly string[],
  caller: Caller,
  run: KeyedRun,
): (KeyedGate & { probe?: () => ReturnType<KeyedRun> | undefined }) | undefined {
  const parsed =
    command === "scope"
      ? parseScope([command, ...argv], { cwd: caller.cwd, home: caller.env.HOME })
      : parseGate(command, [command, ...argv], { cwd: caller.cwd, home: caller.env.HOME });
  if (parsed.status !== "ok" || hiddenHarness(parsed.namespace, caller)) return undefined;
  try {
    for (const value of argv) opaqueArgument(value, caller.env);
  } catch {
    return undefined;
  }
  if (command === "scope" && scopeStoreInCheckout(parsed.namespace, caller)) return undefined;
  const ns = parsed.namespace;
  const forge = ns.status === true || FORGE.some((name) => (ns[name] ?? null) !== null);
  const check: Revalidate =
    command === "land-check"
      ? landing(argv, ns, caller)
      : (previous) => (stands(command, ns, caller) ? previous : undefined);
  const probe = () => rehearse(() => run(command, argv, caller));
  const refuse = () => {
    throw new Error("a stored result is checked without writing");
  };
  return {
    ns: Object.fromEntries(
      Object.entries(ns).filter(([name]) => !name.startsWith("_") && name !== "idempotency_key"),
    ),
    run: (ledger) => (forge ? undefined : first(() => run(command, argv, caller), ledger)),
    // A forge call is Python's, and none of it may be tried ahead of the store.
    ...(forge ? {} : { probe }),
    ...(command === "scope"
      ? {}
      : {
          revalidate: (previous, range) =>
            previous.status !== 0 || !given(ns.ref)
              ? previous
              : withBeforeWrite(refuse, () => check(previous, range)),
        }),
  };
}
