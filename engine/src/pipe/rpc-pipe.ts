import { blankPathOption } from "../commands/shared/blank-path.ts";
import { helpText } from "../commands/shared/help.ts";
import { record } from "../contracts.ts";
import { adviseRetry, invalidKeyMessage, validKey } from "../rpc-idempotency.ts";
import { takeKey } from "../slice-router/rpc-gates.ts";

export { blankPathOption };

type PipeCaller = { env: NodeJS.ProcessEnv; pipe?: boolean; durable?: boolean | undefined };
type Reply = {
  jsonrpc: string;
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: string | undefined };
};

const error = (id: unknown, code: number, message: string, data?: string): Reply => ({
  jsonrpc: "2.0",
  id,
  error: { code, message, data },
});

export function pipeRefusal(id: unknown, message: string): Reply {
  return {
    jsonrpc: "2.0",
    id,
    result: { status: 1, stdout: "action: " + message + "\n", stderr: "" },
  };
}

export function pipeKeyedHelp(
  command: string,
  argv: readonly string[],
  id: unknown,
  caller: PipeCaller,
  method: string,
  harness: string | null,
): Reply | undefined {
  if (caller.pipe !== true || method !== "mutate" || harness !== null) return undefined;
  const flag = "--idempotency-key";
  const match = (arg: string) => arg === flag || arg.startsWith(flag + "=");
  const index = argv.findIndex(match);
  if (index === -1 || index !== argv.findLastIndex(match)) return undefined;
  const next = argv[index + 1];
  const drop = argv[index] === flag && next !== "--help" && next !== "-h" ? 2 : 1;
  const rest = argv.toSpliced(index, drop);
  if (rest.length !== 1 || (rest[0] !== "--help" && rest[0] !== "-h")) return undefined;
  const stdout = helpText(command, rest, caller.env);
  return stdout === undefined
    ? undefined
    : { jsonrpc: "2.0", id, result: { status: 0, stdout, stderr: "", writes: false } };
}

export function pipeSnapshotBlankPath<T>(
  command: string,
  argv: string[],
  caller: PipeCaller,
  keyed: boolean,
  defer: T,
  invoke: (args: string[]) => Reply | T,
): (() => Reply | T) | T | undefined {
  if (
    caller.pipe !== true ||
    command !== "snapshot" ||
    !blankPathOption(argv, ["--out", "--assets", "--repo", "--repo-dir"])
  )
    return undefined;
  if (!keyed) return () => invoke(argv);
  const taken = takeKey(argv, false);
  if (!taken) return defer;
  return () => {
    const out = invoke(taken.rest);
    return typeof out === "object" &&
      out !== null &&
      "result" in out &&
      record(out.result) &&
      out.result.status === 1 &&
      typeof out.result.stdout === "string" &&
      out.result.stdout.startsWith("error: ")
      ? out
      : defer;
  };
}

export function invalidSoleKey(
  command: string,
  argv: readonly string[],
  id: unknown,
  caller: PipeCaller,
  index: number,
  flag: string | undefined,
  key: string | undefined,
): Reply | undefined {
  if (
    key === undefined ||
    index !== 0 ||
    argv.length !== (flag === "--idempotency-key" ? 2 : 1) ||
    !["severity", "policy", "check", "log"].includes(command) ||
    validKey.test(key)
  )
    return undefined;
  if (caller.pipe === true) return pipeRefusal(id, invalidKeyMessage);
  const response = error(id, -32000, "Command could not complete; check inputs and local state");
  if (caller.durable === true && response.error) adviseRetry(response.error, invalidKeyMessage);
  return response;
}

export function pipeBoardAction<T>(
  command: string,
  caller: PipeCaller,
  admitted: () => boolean,
  invoke: () => T,
): (() => T) | undefined {
  if (caller.pipe !== true || command !== "board") return undefined;
  return admitted() ? invoke : undefined;
}
