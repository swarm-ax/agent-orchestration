/**
 * The gate commands of a keyed CLI call (#618 B2c). A stored success stands only while the gate
 * would still pass: `orch_review_cap.revalidate_key` and `orch_landing_once.revalidate_settled`.
 * Whatever is not proven here defers, and Python reads the same receipt.
 */
import { shellLine } from "../commands/landing/command.ts";
import { landCheckCmd, type NodeLandingEnv } from "../commands/landing/entry-p9b.ts";
import * as facts from "../commands/landing/node-facts.ts";
import { forge as f } from "../commands/review/node-round-io.ts";
import { parseGate } from "../commands/shared/namespace.ts";
import { detectDiscoveryHarness } from "../host/discovery.ts";
import { opaqueArgument } from "../host/text.ts";
import { askNewKey, type KeyedGate, type KeyedRun } from "../rpc-idempotency.ts";
import { given, stands } from "./keyed-stands.ts";
import {
  checkStored,
  recordedForgeRange,
  recordedOutputs,
  rehearse,
  resetWrite,
  writeTargets,
} from "./wrote.ts";

type Ns = Readonly<Record<string, unknown>>;
type Caller = Parameters<KeyedRun>[2];
type Revalidate = KeyedGate["revalidate"];

export const keyedGates: ReadonlySet<string> = new Set(
  "select dispatch-check review-round land-check".split(" "),
);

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
function first(
  work: () => ReturnType<KeyedRun>,
  ledger: string,
  told?: (cause: string) => string,
): ReturnType<KeyedGate["run"]> {
  resetWrite();
  try {
    const answer = work();
    if (answer.status === "defer") return told && { stopped: told(answer.reason) };
    if (unkeyed(answer)) return undefined;
    const { exitCode: status, stderr } = answer;
    const files = recordedOutputs();
    // An output file can have such a name too, and then it is no ledger write.
    const own = (path: string) =>
      (path === ledger || path.startsWith(ledger + ".archive-")) &&
      files.every((file) => file.path !== path);
    const range = recordedForgeRange();
    return {
      ...(range === undefined ? {} : { forge_range: f.toJson(range as f.PyJson) }),
      result: { status, stdout: status === 0 ? answer.stdout : askNewKey(answer.stdout), stderr },
      streams: writeTargets().some(own) ? [ledger] : [],
      files,
    };
  } finally {
    resetWrite();
  }
}

/** What to do about a call that its engine cannot finish once the key is reserved. */
function stopText(command: string, argv: readonly string[], ns: Ns, key: string, caller: Caller) {
  const python = caller.env.AO_ALLOW_PYTHON === "0" ? "" : "AO_ENGINE=python ";
  // A key has up to 128 characters.
  const next = ["orch.py", command, ...argv, "--idempotency-key", key.slice(0, 122) + "-retry"];
  const where = given(ns.target) ? ns.target : given(ns.ref) ? ns.ref : "the item";
  return (cause: string) =>
    `inspect ${where} on the forge, then run ${python}${shellLine(next)}; ` +
    `cause: the engine stopped after it reserved key ${key} (${cause})`;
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
  const parsed = parseGate(command, [command, ...argv], { cwd: caller.cwd, home: caller.env.HOME });
  if (parsed.status !== "ok" || hiddenHarness(parsed.namespace, caller)) return undefined;
  for (const value of argv) opaqueArgument(value, caller.env);
  const ns = parsed.namespace;
  const set = (name: string) => (ns[name] ?? null) !== null;
  // Every call that reads or changes a forge, or a file that stands for its range, names one of these.
  const forge = set("adapter") || set("forge_state");
  // A first run that clears a follow-up, or transfers a plan over a live range, is Python's.
  const python = set("clear_followup") || (forge && set("plan_ref"));
  const check: Revalidate =
    command === "land-check"
      ? landing(argv, ns, caller)
      : (previous) => (stands(command, ns, caller) ? previous : undefined);
  const probe = () => rehearse(() => run(command, argv, caller), forge);
  return {
    ns: Object.fromEntries(
      Object.entries(ns).filter(([name]) => !name.startsWith("_") && name !== "idempotency_key"),
    ),
    run: (ledger, key) => {
      const told = forge ? stopText(command, argv, ns, key, caller) : undefined;
      return first(() => run(command, argv, caller), ledger, told);
    },
    // Without a probe a first run never starts here.
    ...(python ? {} : { probe }),
    revalidate: (previous, range) => {
      if (previous.status !== 0 || !given(ns.ref)) return previous;
      // What needs Python is found before the forge is asked.
      const left = () => check(previous, range) === undefined;
      if (forge && rehearse(left, true) === true) return undefined;
      return checkStored(() => check(previous, range));
    },
  };
}
