import { keyedCommands, keyedMutation, type KeyedRun } from "../rpc-idempotency.ts";
import { routeCommand, runtimeSettings } from "./router.ts";
import type { Dispatch } from "./wire.ts";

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
  if (command !== "operator-turn" && !keyedCommands.has(command)) return undefined;
  if (runtimeSettings(route.assets, route.env, route).engine !== "ts") return undefined;
  // An override, or an invalid one, keeps the command and its receipts Python's.
  const { runtime } = routeCommand(command, route);
  if (runtime !== "native" && runtime !== "node") return undefined;
  const flag = "--idempotency-key";
  const index = argv.findIndex((arg) => arg === flag || arg.startsWith(flag + "="));
  const separate = argv[index] === flag;
  const key = separate ? argv[index + 1] : argv[index]?.slice(flag.length + 1);
  if (key === undefined || (separate && key.startsWith("-"))) return undefined;
  // Removing the key must not give an earlier option the value that follows the key.
  const previous = argv[index - 1] ?? "";
  if (previous.startsWith("--") && !previous.includes("=")) return undefined;
  const run: KeyedRun = (name, args, caller) =>
    dispatch(name, args, { ...context, route: { ...route, env: caller.env } });
  const rest = argv.filter((_, at) => at !== index && !(separate && at === index + 1));
  const reply = keyedMutation(command, rest, { cwd, env: route.env }, key, run);
  if (reply === undefined) return undefined;
  if (!("result" in reply))
    return { status: "handled", exitCode: 1, stdout: `action: ${reply.message}\n`, stderr: "" };
  const { status, stdout, stderr } = reply.result;
  return { status: "handled", exitCode: status, stdout, stderr };
}
