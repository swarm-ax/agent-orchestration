import { keyedCommands, keyedMutation, type KeyedRun } from "../rpc-idempotency.ts";
import { holdingIdentity, identityHold } from "./identity-holds.ts";
import { gateCall, keyedGates } from "./keyed-gates.ts";
import { routeCommand, runtimeSettings } from "./router.ts";
import type { Dispatch } from "./wire.ts";
import { resetWrite, withBeforeWrite } from "./wrote.ts";

/** The key and the other arguments, or `undefined` when only argparse can tell them apart. */
function takeKey(argv: readonly string[], isGate: boolean) {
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

/** The identity hold of a keyed gate, found without its key and without a write. */
function heldWithoutKey(plain: Dispatch, ...[command, argv, context]: Parameters<Dispatch>) {
  const taken = keyedGates.has(command) ? takeKey(argv, true) : undefined;
  if (taken === undefined) return undefined;
  const refuse = () => {
    throw new Error("an identity hold is looked for without writing");
  };
  try {
    const probe = () => identityHold(plain, command, taken.rest, context);
    const { result, held } = withBeforeWrite(refuse, probe);
    return held ? result : undefined;
  } catch {
    // The handler got as far as a write, so it holds on nothing.
    return undefined;
  } finally {
    resetWrite();
  }
}

/**
 * The dispatch of a call that carries `--idempotency-key`. Without Python an identity hold is
 * answered first: the key store writes its directory and lock before the handler runs.
 */
export function keyedDispatch(plain: Dispatch): Dispatch {
  const keyed = holdingIdentity((command, argv, ctx) => {
    return runKeyed(command, argv, plain, ctx) ?? plain(command, argv, ctx);
  });
  return (command, argv, ctx) =>
    (ctx.route.allowPython === false ? heldWithoutKey(plain, command, argv, ctx) : undefined) ??
    keyed(command, argv, ctx);
}

/**
 * A CLI mutation with `--idempotency-key`, run once behind the receipts and lock Python shares
 * (`orch_idempotency.py`). `undefined` when the form is not covered or its handler defers: nothing
 * was written, and the plain handler then names its own reason, which it does before any effect.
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
  const taken = takeKey(argv, isGate);
  if (taken === undefined) return undefined;
  const { key, rest } = taken;
  const run: KeyedRun = (name, args, caller) =>
    dispatch(name, args, { ...context, route: { ...route, env: caller.env } });
  const caller = { cwd, env: route.env };
  const gate = isGate ? gateCall(command, rest, caller, run) : undefined;
  if (isGate && gate === undefined) return undefined;
  const reply = keyedMutation(command, rest, caller, key, run, gate);
  if (reply === undefined) return undefined;
  if (!("result" in reply))
    return { status: "handled", exitCode: 1, stdout: `action: ${reply.message}\n`, stderr: "" };
  const { status, stdout, stderr } = reply.result;
  return { status: "handled", exitCode: status, stdout, stderr };
}
