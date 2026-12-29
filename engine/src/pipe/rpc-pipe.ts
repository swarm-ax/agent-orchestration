import cli from "../../contracts/cli-v1.json" with { type: "json" };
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

const KEY_FLAG = "--idempotency-key";
const isHelp = (arg: string | undefined): arg is "--help" | "-h" =>
  arg === "--help" || arg === "-h";

function isKnownOption(command: string, token: string): boolean {
  if (isHelp(token)) return true;
  if (!Object.hasOwn(cli.orch, command)) return false;
  const flags: readonly string[] = cli.orch[command as keyof typeof cli.orch];
  return flags.includes(token);
}

function helpReply(
  command: string,
  flag: "--help" | "-h",
  id: unknown,
  caller: PipeCaller,
): Reply | undefined {
  const stdout = helpText(command, [flag], caller.env);
  return stdout === undefined
    ? undefined
    : { jsonrpc: "2.0", id, result: { status: 0, stdout, stderr: "", writes: false } };
}

function helpFirstKey(
  command: string,
  argv: readonly string[],
  id: unknown,
  caller: PipeCaller,
): Reply | undefined {
  const first = argv[0];
  if (!isHelp(first)) return undefined;
  const keyToken = argv[1] ?? "";
  if (keyToken === KEY_FLAG) {
    if (argv.length === 2 || (argv.length === 3 && !(argv[2] ?? "").startsWith("-")))
      return helpReply(command, first, id, caller);
    return undefined;
  }
  return argv.length === 2 ? helpReply(command, first, id, caller) : undefined;
}

function leadingKeyHelp(
  command: string,
  argv: readonly string[],
  id: unknown,
  caller: PipeCaller,
): Reply | undefined {
  const next = argv[1];
  if ((argv[0] ?? "") !== KEY_FLAG)
    return argv.length === 2 && isHelp(next) ? helpReply(command, next, id, caller) : undefined;
  if (next !== undefined && isKnownOption(command, next) && argv.slice(1).some(isHelp)) {
    const usage = helpText(command, ["--help"], caller.env)?.split("\n")[0];
    return usage === undefined
      ? undefined
      : error(
          id,
          -32602,
          "Invalid params",
          `${usage}\norch.py ${command}: error: argument --idempotency-key: expected one argument\n`,
        );
  }
  if (next === undefined || next.startsWith("-") || argv.length !== 3 || !isHelp(argv[2]))
    return undefined;
  return helpReply(command, argv[2], id, caller);
}

export function pipeKeyedHelp(
  command: string,
  argv: readonly string[],
  id: unknown,
  caller: PipeCaller,
  method: string,
  harness: string | null,
): Reply | undefined {
  if (caller.pipe !== true || method !== "mutate" || harness !== null || argv.includes("--"))
    return undefined;
  const match = (arg: string) => arg === KEY_FLAG || arg.startsWith(KEY_FLAG + "=");
  const index = argv.findIndex(match);
  if (index === -1 || index !== argv.findLastIndex(match)) return undefined;
  if (index === 1) return helpFirstKey(command, argv, id, caller);
  return index === 0 ? leadingKeyHelp(command, argv, id, caller) : undefined;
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
