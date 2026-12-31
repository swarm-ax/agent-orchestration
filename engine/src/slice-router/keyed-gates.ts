/**
 * The gate commands of a keyed CLI call (#618 B2c). A stored success stands only while the gate
 * would still pass: `orch_review_cap.revalidate_key` and `orch_landing_once.revalidate_settled`.
 * Whatever is not proven here defers, and Python reads the same receipt.
 */
import { landCheckCmd, type NodeLandingEnv } from "../commands/landing/entry-p9b.ts";
import { toJson } from "../commands/landing/forge/landing-adapter.ts";
import * as facts from "../commands/landing/node-facts.ts";
import { forge as f } from "../commands/review/node-round-io.ts";
import { parseGate } from "../commands/shared/namespace.ts";
import { detectDiscoveryHarness } from "../host/discovery.ts";
import { opaqueArgument } from "../host/text.ts";
import { askNewKey, type KeyedGate, type KeyedRun } from "../rpc-idempotency.ts";
import { given, stands } from "./keyed-stands.ts";
import {
  beforeEffects,
  checkOnly,
  recordedForgeRange,
  recordedOutputs,
  resetWrite,
  writeTargets,
} from "./wrote.ts";

type Ns = Readonly<Record<string, unknown>>;
type Caller = Parameters<KeyedRun>[2];
type Revalidate = KeyedGate["revalidate"];

export const keyedGates: ReadonlySet<string> = new Set(
  "select dispatch-check review-round land-check scope".split(" "),
);

/** Whether the discovery bridge would hand Python a harness these arguments do not show. */
function hiddenHarness({ available, current_harness: harness }: Ns, { env }: Caller): boolean {
  if (!given(available) || !available.startsWith("@") || given(harness)) return false;
  const set = (env.AGENT_ORCHESTRATION_HARNESS ?? "").trim() !== "";
  return !set && detectDiscoveryHarness(env) !== "t3";
}

/** The first run, behind the reservation its first write publishes. */
function first(work: () => ReturnType<KeyedRun>, ledger: string): ReturnType<KeyedGate["run"]> {
  resetWrite();
  try {
    const answer = work();
    if (answer.status === "defer") return undefined;
    const { exitCode: status, stderr } = answer;
    // argparse refuses before Python looks at the key.
    if (status === 2 && stderr.startsWith("usage: ")) return undefined;
    const made = recordedOutputs().map((path): [string, boolean] => [path, false]);
    const wrote = [...writeTargets(), ...made];
    // A ledger write is never transient; an output file of that name is.
    const own = ([path, transient]: [string, boolean]) => path === ledger && !transient;
    const range = recordedForgeRange();
    return {
      ...(range === undefined
        ? {}
        : { forge_range: toJson(range as Parameters<typeof toJson>[0]) }),
      result: { status, stdout: status === 0 ? answer.stdout : askNewKey(answer.stdout), stderr },
      streams: wrote.some(own) ? [ledger] : [],
      files: wrote
        .filter((write) => !own(write))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([path, transient]) => ({ path, transient })),
    };
  } finally {
    resetWrite();
  }
}

/** The land-check decision again, recording nothing, or the settled effect against the live range. */
function landing(argv: readonly string[], ns: Ns, caller: Caller): Revalidate {
  return (previous, range) => {
    const approved =
      range === undefined ? {} : { _approved_range: f.toPy(range as Parameters<typeof f.toPy>[0]) };
    if (given(ns.operation)) {
      if (range === undefined) return previous;
      const env: NodeLandingEnv = { ...caller, out: () => undefined };
      const a = { ...ns, ...approved };
      const ports = facts.p9a.nodeAdmissionPorts(env, a, { decided: "", read: () => "" });
      return f.revalidateSettled(ports, a, previous);
    }
    if (given(ns.clear_followup)) return previous;
    const again = { ...caller, private: { ...approved, _revalidate_only: true } };
    const seen = landCheckCmd(["land-check", ...argv], again);
    if (seen.status === "defer") return undefined;
    const { exitCode: status, stdout, stderr } = seen;
    return status === 0 ? previous : { status, stdout: askNewKey(stdout), stderr };
  };
}

const KEY = "--idempotency-key";
const at = ({ cwd, env }: Caller) => ({ cwd, home: env.HOME });

/**
 * The last key of a gate call and the arguments without any key, or `undefined` for Python. The gate's
 * own parser decides: both forms must parse. No flag takes more than one value, so only the key goes.
 */
export function gateKey(
  command: string,
  argv: readonly string[],
  caller: Caller,
): { key: string; rest: string[] } | undefined {
  const whole = parseGate(command, [command, ...argv], at(caller));
  if (whole.status !== "ok") return undefined;
  const key = whole.namespace.idempotency_key;
  const rest = argv.filter(
    (arg, i) => argv[i - 1] !== KEY && arg !== KEY && !arg.startsWith(KEY + "="),
  );
  const bare = parseGate(command, [command, ...rest], at(caller));
  if (typeof key !== "string" || bare.status !== "ok" || "idempotency_key" in bare.namespace)
    return undefined;
  return { key, rest };
}

/** `undefined` when these arguments have no `vars(args)` here. */
export function gateCall(
  command: string,
  argv: readonly string[],
  caller: Caller,
  run: KeyedRun,
): (KeyedGate & { probe: () => ReturnType<KeyedRun> | undefined }) | undefined {
  const parsed = parseGate(command, [command, ...argv], at(caller));
  if (parsed.status !== "ok" || hiddenHarness(parsed.namespace, caller)) return undefined;
  // A plan's proof leaves what an executable adapter adds to a range to Python, which must then ask.
  const { plan_ref: plan, adapter } = parsed.namespace;
  if (given(plan) && given(adapter) && adapter !== "github") return undefined;
  for (const value of argv) opaqueArgument(value, caller.env);
  const ns = parsed.namespace;
  const check: Revalidate =
    command === "land-check"
      ? landing(argv, ns, caller)
      : (previous) => (stands(command, ns, caller) ? previous : undefined);
  // Archive reads can publish summaries without taking a ledger lock. Keep the
  // admission probe read-only and leave the caller's cache policy for execution.
  const lands = command === "land-check";
  const probe = () =>
    beforeEffects(
      () => run(command, argv, { ...caller, env: { ...caller.env, AO_LEDGER_CACHE: "0" } }),
      lands,
    );
  /** The check once a probe of it finds nothing for Python, which would ask the forge again. */
  const stood: Revalidate = (previous, range) => {
    const python = "python";
    if (lands && beforeEffects(() => check(previous, range) ?? python, true) === python)
      return undefined;
    return checkOnly(() => check(previous, range));
  };
  return {
    ns: Object.fromEntries(
      Object.entries(ns).filter(([name]) => !name.startsWith("_") && name !== "idempotency_key"),
    ),
    run: (ledger) => first(() => run(command, argv, caller), ledger),
    probe,
    // `scope` is not among the commands Python checks again.
    revalidate: (previous, range) =>
      previous.status !== 0 || command === "scope" || !given(ns.ref)
        ? previous
        : stood(previous, range),
  };
}
