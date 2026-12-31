import cli from "../contracts/cli-v1.json" with { type: "json" };
import { helpText } from "./commands/shared/help.ts";
import { decode } from "./commands/shared/rpc-decode.ts";
import { record } from "./contracts.ts";
import {
  invalidSoleKey,
  pipeBoardAction,
  pipeKeyedHelp,
  pipeRefusal,
  pipeSnapshotBlankPath,
} from "./pipe/rpc-pipe.ts";
import {
  admitCommand,
  findBlockedBatchStep,
  isValidRpcId,
  lateDeferReply,
  notRunReply,
  parserReply,
  rangeRefusal,
  refusedBatchReplies,
  resolveCaller,
  usageError,
  type PreflightStep,
  type RpcReply as Reply,
} from "./rpc-batch.ts";
import {
  hasKey,
  adviseRetry,
  encode,
  deferOptions,
  isDurableFailure,
  keyedCommands,
  preflightKeyed,
  validFrictionPrefix,
} from "./rpc-idempotency.ts";
import {
  effectCount,
  resetWrite,
  vetoesPython,
  withSyncMode,
  setReadOnlyQuery,
  writeGuard,
  withCallerProcessState,
} from "./rpc-process-state.ts";
import * as slices from "./slice-router/entry.ts";
import {
  type Permit,
  rpcHandler,
  rpcMutation,
  keyedGates,
  takeKey,
} from "./slice-router/rpc-gates.ts";

const supported = new Set([
  "severity",
  "classify",
  "surface",
  "history",
  "plan-check",
  "backlog",
  "scope",
  "policy",
  "check",
  "item",
  "log",
  "snapshot",
]);
type RpcOptions = {
  permit?: Permit | undefined;
  durable?: boolean | undefined;
  onRefuse?: (() => void) | undefined;
};
type Caller = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  pipe?: boolean;
  noPython?: boolean;
} & RpcOptions;
const error = (id: unknown, code: number, message: string, data?: string): Reply => ({
  jsonrpc: "2.0",
  id,
  error: { code, message, data },
});
const defer = Symbol("defer");
type Action = Reply | typeof defer | (() => Reply | typeof defer);
const invalid = () => error(null, -32600, "Invalid Request");
const failure = (id: unknown) => error(id, -32603, "Internal error");
const paramsError = (id: unknown, data?: string) => error(id, -32602, "Invalid params", data);

function invoke(
  command: string,
  argv: string[],
  id: unknown,
  caller: Caller,
  query: boolean,
): Reply | typeof defer {
  const route = {
    env: caller.env,
    assets: { preferences: { runtime: { engine: "ts" } } },
    nativeAvailable: false,
    nodeAvailable: true,
  };
  const handler = rpcHandler(command);
  resetWrite();
  const prior = setReadOnlyQuery(query);
  try {
    const result =
      caller.durable === true
        ? withSyncMode("row", () => handler(command, argv, { cwd: caller.cwd, route }))
        : handler(command, argv, { cwd: caller.cwd, route });
    if (result.status === "defer") {
      return writeGuard([command, ...argv]) === undefined ? defer : failure(id);
    }
    const { exitCode: status, stdout, stderr } = result;
    if (status === 2 && stderr.startsWith("usage: ")) return paramsError(id, stderr);
    if (argv.includes("--json") && caller.pipe !== true)
      return {
        jsonrpc: "2.0",
        id,
        result: { status, stderr, output: decode(Buffer.from(stdout)) },
      };
    return { jsonrpc: "2.0", id, result: { status, stdout, stderr } };
  } finally {
    setReadOnlyQuery(prior);
    resetWrite();
  }
}

function validArgs(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((arg: unknown) => typeof arg === "string");
}

const known = (c: unknown): c is string => typeof c === "string" && Object.hasOwn(cli.orch, c);

// A refused flattened `--ref` must be answered here: a deferral would let Python write it.
const refused = new WeakSet<object>();
const refuse = (reply: Reply): Reply => (refused.add(reply), reply);

function prepare(
  method: string,
  params: unknown,
  id: unknown,
  caller: Caller,
  batch: boolean,
): Action {
  if (method !== "query" && method !== "mutate") return error(id, -32601, "Method not found");
  if (
    !record(params) ||
    JSON.isRawJSON(params) ||
    Object.keys(params).some((key) => !["command", "argv", "harness"].includes(key))
  )
    return paramsError(id);
  const { command, argv = [], harness = null } = params;
  if (!known(command) || !validArgs(argv) || (harness !== null && typeof harness !== "string"))
    return paramsError(id);
  return prepareCommand(method, command, argv, harness, id, caller, batch);
}

function prepareCommand(
  method: string,
  command: string,
  argv: string[],
  harness: string | null,
  id: unknown,
  caller: Caller,
  batch: boolean,
): Action {
  const flat = slices.flatRefRefusal([command, ...argv], caller);
  if (flat !== undefined) return refuse(paramsError(id, flat));
  if (caller.permit?.(command, argv) === false) return defer;
  if (harness?.startsWith("--") === true)
    return paramsError(
      id,
      "usage: orch.py [-h] <command> ...\norch.py: error: argument --harness: expected one argument\n",
    );
  const keyedHelp = pipeKeyedHelp(command, argv, id, caller, method, harness);
  if (keyedHelp !== undefined) return keyedHelp;
  if (deferOptions(argv, harness, method)) return defer;
  if (batch && command === "surface") return defer;
  return commandAction(command, argv, method, id, withHarness(caller, harness));
}

function withHarness(caller: Caller, harness: string | null): Caller {
  if (harness === null || harness.trim() === "") return caller;
  return { ...caller, env: { ...caller.env, AGENT_ORCHESTRATION_HARNESS: harness } };
}

function mutationReply(
  reply: NonNullable<ReturnType<typeof rpcMutation>>,
  caller: Caller,
  id: unknown,
): Reply {
  if ("result" in reply) return { jsonrpc: "2.0", id, result: reply.result };
  if (caller.pipe === true) return pipeRefusal(id, reply.message);
  const response =
    reply.code === -32603
      ? failure(id)
      : error(id, -32000, "Command could not complete; check inputs and local state");
  if ((caller.durable === true || isDurableFailure(reply)) && response.error)
    adviseRetry(response.error, reply.message);
  return response;
}

function missingNoteReply(
  command: string,
  argv: string[],
  caller: Caller,
  id: unknown,
  index: number,
): Reply | typeof defer | undefined {
  const previous = argv[index - 1] ?? "";
  if (!previous.startsWith("--") || previous.includes("=")) return undefined;
  if (command !== "log" || previous !== "--note") return defer;
  if (!validFrictionPrefix(argv.slice(0, index - 1), caller.env)) return defer;
  const usage = helpText("log", ["--help"], caller.env)?.split("\n")[0];
  return usage === undefined
    ? defer
    : paramsError(id, usage + "\norch.py log: error: argument --note: expected one argument\n");
}

function keyedAction(
  command: string,
  argv: string[],
  caller: Caller,
  id: unknown,
  index: number,
  key: string | undefined,
): Action {
  if (command !== "operator-turn" && !keyedCommands.has(command) && !keyedGates.has(command))
    return defer;
  const missing = missingNoteReply(command, argv, caller, id, index);
  if (missing !== undefined) return missing;
  const separate = argv[index] === "--idempotency-key";
  if (key === undefined || (separate && key.startsWith("-"))) return defer;
  const rest = keyedGates.has(command)
    ? takeKey(argv, true)?.rest
    : argv.toSpliced(index, separate ? 2 : 1);
  if (!rest) return defer;
  // Rule #3000: decide deterministic defers read-only before mkdirSync/lock when AO_ALLOW_PYTHON=0.
  const keyedCaller =
    caller.noPython === true || caller.pipe === true ? { ...caller, pipe: true } : caller;
  const fn: () => Reply | typeof defer = () => {
    const reply = rpcMutation(command, rest, keyedCaller, key);
    return reply ? mutationReply(reply, caller, id) : defer;
  };
  keyedPreflights.set(fn, () =>
    keyedCommands.has(command) && !keyedGates.has(command)
      ? preflightKeyed(command, rest, keyedCaller, key)
      : false,
  );
  return fn;
}

const keyedPreflights = new WeakMap<object, () => boolean>();

function commandAction(
  command: string,
  argv: string[],
  method: string,
  id: unknown,
  caller: Caller,
): Action {
  const answer = parserReply(command, argv, id, caller, defer);
  if (answer !== undefined) return answer;
  const index = argv.findIndex(
    (arg) => arg === "--idempotency-key" || arg.startsWith("--idempotency-key="),
  );
  const keyed = index !== -1;
  const flag = argv[index];
  const key =
    flag === "--idempotency-key" ? argv[index + 1] : flag?.slice("--idempotency-key=".length);
  if (
    keyed &&
    key === undefined &&
    ["severity", "policy", "check", "snapshot", "classify"].includes(command)
  )
    return usageError(
      id,
      `usage: orch.py ${command} [options]\norch.py ${command}: error: argument --idempotency-key: expected one argument\n`,
      caller,
      defer,
    );
  if (method === "query") {
    const allowed = admitCommand(command, argv, id, caller, defer);
    if (typeof allowed !== "boolean") return allowed;
    if (!allowed || keyed) return error(id, -32602, "Use mutate for commands that can write state");
  }
  const blankSnapshot = pipeSnapshotBlankPath(command, argv, caller, keyed, defer, (args) =>
    invoke(command, args, id, caller, method === "query"),
  );
  if (blankSnapshot !== undefined) return blankSnapshot;
  const badKey = invalidSoleKey(command, argv, id, caller, index, flag, key);
  if (badKey !== undefined) return badKey;
  if (keyed) return keyedAction(command, argv, caller, id, index, key);
  const board = pipeBoardAction(
    command,
    caller,
    () => admitCommand(command, argv, id, caller, defer) === true,
    () => invoke(command, argv, id, caller, method === "query"),
  );
  if (board !== undefined) return board;
  // Even a surface query can record a gate when an index exists.
  if (command === "surface" || !supported.has(command)) return defer;
  return () => invoke(command, argv, id, caller, method === "query");
}

type Step = PreflightStep & { action: Action };
const badStep: Step = { action: invalid(), notify: false, id: null, mutation: false };
function step(item: unknown, caller: Caller | undefined, batch: boolean): Step {
  if (!record(item) || item.jsonrpc !== "2.0" || typeof item.method !== "string") return badStep;
  const { id = null, method, params = {} } = item;
  if (!isValidRpcId(id) || (!caller && !method)) return badStep;
  const action = caller
    ? prepare(method, params, id, caller, batch)
    : error(id, -32602, "Invalid cwd");
  const given = record(params) ? params : {};
  const command = typeof given.command === "string" ? given.command : undefined;
  const argv = validArgs(given.argv) ? given.argv : undefined;
  const mutation = method === "mutate" && !(typeof action === "object" && refused.has(action));
  const advise = caller?.durable === true && method === "mutate" && hasKey(given.argv);
  const preflight = typeof action === "function" ? keyedPreflights.get(action) : undefined;
  const notify = !Object.hasOwn(item, "id");
  return { action, notify, id, mutation, command, argv, advise, preflight };
}

function evalStep(item: Step, unsafe: boolean): Reply | typeof defer {
  if (unsafe) return notRunReply(item.id);
  try {
    return typeof item.action === "function" ? item.action() : item.action;
  } catch {
    return failure(item.id);
  }
}

function encodeReplies(replies: readonly Reply[], batch: boolean): string {
  return replies.length === 0 ? "" : encode(batch ? replies : replies[0]);
}

function execute(request: unknown, caller: Caller | undefined): string | undefined {
  const batch = Array.isArray(request) && request.length > 0;
  const steps = (batch ? request : [request]).map((item: unknown) => step(item, caller, batch));
  const held = steps.some(({ action }) => typeof action === "object" && refused.has(action));
  // Until a step writes, one that needs Python stops the whole batch, whatever ran before it.
  const stop = (blocked: PreflightStep): string | undefined => {
    if (caller?.noPython !== true) return undefined;
    caller.onRefuse?.();
    return encodeReplies(refusedBatchReplies(steps, blocked, caller.pipe === true), batch);
  };
  const blocked = findBlockedBatchStep(steps, held, defer);
  if (blocked !== undefined) return stop(blocked);
  const replies: Reply[] = [];
  const start = effectCount();
  for (const item of steps) {
    const unsafe = held && (item.mutation || item.action === defer);
    let response = evalStep(item, unsafe);
    const committed = effectCount() !== start;
    if (response === defer) {
      if (!held && !committed) return stop(item);
      response = held ? notRunReply(item.id) : lateDeferReply(item.id);
      if (committed) caller?.onRefuse?.();
    }
    if (item.advise === true && response.error) adviseRetry(response.error);
    if (!item.notify) replies.push(response);
  }
  return encodeReplies(replies, batch);
}

/** Undefined is a pre-effect deferral. An empty string is a completed notification. */
export function executeRpc(
  raw: Uint8Array,
  context: unknown = null,
  options: Permit | RpcOptions = {},
  pipe = false,
): string | undefined {
  let request: unknown;
  const extra: RpcOptions = typeof options === "function" ? { permit: options } : options;
  // Read before the caller's environment replaces the process's own.
  const noPython = vetoesPython(context);
  try {
    request = decode(raw);
  } catch (cause) {
    if (cause instanceof RangeError) {
      if (!noPython) return undefined;
      extra.onRefuse?.();
      return encode(rangeRefusal(pipe));
    }
    return encode(error(null, -32700, "Parse error"));
  }
  const caller = resolveCaller(context);
  if (!caller) return execute(request, undefined);
  return withCallerProcessState(caller, (valid) =>
    execute(request, valid ? { ...caller, pipe, ...extra, noPython } : undefined),
  );
}
