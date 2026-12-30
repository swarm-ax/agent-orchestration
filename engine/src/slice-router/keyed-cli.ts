import { keyedCommands, keyedMutation, type KeyedRun } from "../rpc-idempotency.ts";
import { gateCall, gateKey, keyedGates } from "./keyed-gates.ts";
import { routeCommand, runtimeSettings } from "./router.ts";
import type { Dispatch } from "./wire.ts";

/** The key and the other arguments, or `undefined` when only argparse can tell them apart. */
export function takeKey(
  argv: readonly string[],
  isGate: boolean,
): { key: string; rest: string[] } | undefined {
  const flag = "--idempotency-key";
  const names = (arg: string) => arg === flag || arg.startsWith(flag + "=");
  const index = argv.findIndex(names);
  // argparse reads the last of several keys.
  if (index !== argv.findLastIndex(names)) return undefined;
  const separate = argv[index] === flag;
  const key = separate ? argv[index + 1] : argv[index]?.slice(flag.length + 1);
  if (key === undefined || (separate && key.startsWith("-"))) return undefined;
  // Removing the key must not give an earlier option the value that follows the key.
  const previous = argv[index - 1] ?? "";
  if (previous.startsWith("--") && !previous.includes("=")) return undefined;
  // A gate takes no positionals, so a value after the key must not join the option before it.
  const next = argv[index + (separate ? 2 : 1)] ?? "-";
  if (isGate && !next.startsWith("-")) return undefined;
  return { key, rest: argv.filter((_, at) => at !== index && !(separate && at === index + 1)) };
}

/**
 * A CLI mutation with `--idempotency-key`, run once behind the receipts and lock Python shares
 * (`orch_idempotency.py`). `undefined` when the form is not covered or its handler defers: nothing
 * was written, and the plain handler then names its own reason, which it does before any effect.
 * A handler that defers on a fresh key returns that defer, so its real reason is named or held.
 * Under `hybrid` Python keeps every keyed call: no shadow count has proven these forms (`stages.ts`).
 */
export function runKeyed(
  command: string,
  argv: readonly string[],
  dispatch: Dispatch,
  context: Parameters<Dispatch>[2],
): ReturnType<Dispatch> | undefined {
  const { cwd, route } = context;
  const isGate = keyedGates.has(command);
  if (command !== "operator-turn" && !isGate && !keyedCommands.has(command)) return undefined;
  if (runtimeSettings(route.assets, route.env, route).engine !== "ts") return undefined;
  // An override, or an invalid one, keeps the command and its receipts Python's.
  const { runtime } = routeCommand(command, route);
  if (runtime !== "native" && runtime !== "node") return undefined;
  const caller = { cwd, env: route.env };
  const taken = isGate ? gateKey(command, argv, caller) : takeKey(argv, false);
  if (taken === undefined) return undefined;
  const { key, rest } = taken;
  let deferred: ReturnType<Dispatch> | undefined;
  const run: KeyedRun = (name, args, { env }) => {
    const seen = dispatch(name, args, { ...context, route: { ...route, env } });
    if (seen.status === "defer") deferred = seen;
    return seen;
  };
  const gate = isGate ? gateCall(command, rest, caller, run) : undefined;
  if (isGate && gate === undefined) return undefined;
  // A gate's own defer answers a fresh key before the store writes or locks anything (#3000).
  const admit = gate && (() => gate.probe()?.status !== "defer");
  const reply = keyedMutation(command, rest, caller, key, run, gate && { ...gate, admit });
  if (reply === undefined) return deferred;
  if (!("result" in reply))
    return { status: "handled", exitCode: 1, stdout: `action: ${reply.message}\n`, stderr: "" };
  const { status, stdout, stderr } = reply.result;
  return { status: "handled", exitCode: status, stdout, stderr };
}
