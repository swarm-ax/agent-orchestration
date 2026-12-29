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
  findBlockedStep,
  isValidRpcId,
  lateDeferReply,
  notRunReply,
  parserReply,
  probeRpcScope,
  refusedReplies,
  resolveCaller,
  usageError,
  type BatchStep,
  type RpcReply as Reply,
} from "./rpc-batch.ts";
import {
  hasKey,
  adviseRetry,
  encode,
  deferOptions,
  isDurableFailure,
  keyedCommands,
  validFrictionPrefix,
} from "./rpc-idempotency.ts";
import {
  effectCount,
  resetWrite,
  runInBatch,
  vetoesPython,
  withKeyedArgv,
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
/** `judge` answers only whether the form of a step already needs Python, as `judged` does. */
type RpcOptions = { durable?: boolean | undefined; judge?: boolean };
type Caller = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  probeBridge?: slices.RouteContext["probeBridge"];
  permit?: Permit;
  pipe?: boolean;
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
    ...(caller.probeBridge === undefined ? {} : { probeBridge: caller.probeBridge }),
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
  if (command === "probe" && harness !== null) {
    const scope = probeRpcScope(caller.env, harness, argv);
    return scope === undefined
      ? defer
      : commandAction(command, argv, method, id, { ...caller, ...scope });
  }
  return commandAction(command, argv, method, id, withHarness(caller, harness));
}

function withHarness(caller: Caller, harness: string | null): Caller {
  if (harness === null || harness.trim() === "") return caller;
  return { ...caller, env: { ...caller.env, AGENT_ORCHESTRATION_HARNESS: harness } };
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
  const previous = argv[index - 1] ?? "";
  if (previous.startsWith("--") && !previous.includes("=")) {
    if (command !== "log" || previous !== "--note") return defer;
    if (!validFrictionPrefix(argv.slice(0, index - 1), caller.env)) return defer;
    const usage = helpText("log", ["--help"], caller.env)?.split("\n")[0];
    if (usage === undefined) return defer;
    const reason = "orch.py log: error: argument --note: expected one argument";
    return paramsError(id, usage + "\n" + reason + "\n");
  }
  const separate = argv[index] === "--idempotency-key";
  if (key === undefined || (separate && key.startsWith("-"))) return defer;
  return () => {
    const rest = keyedGates.has(command)
      ? takeKey(argv, true)?.rest
      : argv.toSpliced(index, separate ? 2 : 1);
    if (!rest) return defer;
    const reply = withKeyedArgv([command, ...argv], () => rpcMutation(command, rest, caller, key));
    if (!reply) return defer;
    if ("result" in reply) return { jsonrpc: "2.0", id, result: reply.result };
    // Only the pipe child returns CLI diagnostics. Public RPC errors stay opaque.
    if (caller.pipe === true) return pipeRefusal(id, reply.message);
    const response =
      reply.code === -32603
        ? failure(id)
        : error(id, -32000, "Command could not complete; check inputs and local state");
    if ((caller.durable === true || isDurableFailure(reply)) && response.error)
      adviseRetry(response.error, reply.message);
    return response;
  };
}

function commandAction(
  command: string,
  argv: string[],
  method: string,
  id: unknown,
  caller: Caller,
): Action {
  const answer = parserReply(command, argv, id, caller, method, defer);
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
  if (command === "surface" || (!supported.has(command) && caller.probeBridge === undefined))
    return defer;
  return () => invoke(command, argv, id, caller, method === "query");
}

type Step = BatchStep & { action: Action; advise?: boolean };
function step(item: unknown, caller: Caller | undefined, batch: boolean): Step {
  const bad = { action: invalid(), notify: false, id: null, mutation: false };
  if (!record(item) || item.jsonrpc !== "2.0" || typeof item.method !== "string") return bad;
  const { id = null, method, params = {} } = item;
  if (!isValidRpcId(id)) return bad;
  if (!caller && !method) return bad;
  const action = caller
    ? prepare(method, params, id, caller, batch)
    : error(id, -32602, "Invalid cwd");
  const mutation = method === "mutate" && !(typeof action === "object" && refused.has(action));
  const advise =
    caller?.durable === true && method === "mutate" && record(params) && hasKey(params.argv);
  const { command, argv } = record(params) ? params : {};
  const given = {
    command: known(command) ? command : undefined,
    argv: validArgs(argv) ? argv : undefined,
  };
  return { action, notify: !Object.hasOwn(item, "id"), id, mutation, advise, ...given };
}

function evalStep({ action, id }: Step): Reply | typeof defer {
  try {
    return typeof action === "function" ? action() : action;
  } catch {
    return failure(id);
  }
}

const encodeReplies = (replies: readonly Reply[], batch: boolean): string =>
  replies.length === 0 ? "" : encode(batch ? replies : replies[0]);

function prepared(request: unknown, caller: Caller | undefined) {
  const batch = Array.isArray(request) && request.length > 0;
  const steps = (batch ? request : [request]).map((item: unknown) => step(item, caller, batch));
  return { batch, steps };
}

/** Empty unless the form of a step already needs Python. No step runs. */
const judged = (request: unknown, caller: Caller | undefined): string | undefined =>
  prepared(request, caller).steps.some(({ action }) => action === defer) ? undefined : "";

// A handler can still defer after inspecting its host. A mutation starts alongside another item
// only when each was judged first, and none can change the answer of a later one.
function execute(
  request: unknown,
  caller: Caller | undefined,
  noPython: boolean,
): string | undefined {
  const { batch, steps } = prepared(request, caller);
  const held = steps.some(({ action }) => typeof action === "object" && refused.has(action));
  const mixed = steps.length > 1 && steps.some((item) => item.mutation);
  // Until a step has an effect, one that needs Python stops the whole batch.
  const stop = (blocked: BatchStep): string | undefined =>
    mixed && noPython ? encodeReplies(refusedReplies(steps, blocked), true) : undefined;
  if (!held) {
    const blocked = mixed ? findBlockedStep(steps, defer) : steps.find((e) => e.action === defer);
    if (blocked !== undefined) return stop(blocked);
  }
  // A row can still find its lock busy, and that stops the batch: no query before it may save.
  const run = (item: Step) => (mixed && !held ? runInBatch(() => evalStep(item)) : evalStep(item));
  const replies: Reply[] = [];
  const start = effectCount();

  for (const item of steps) {
    const { action, notify, id, mutation, advise } = item;
    let response = held && (mutation || action === defer) ? notRunReply(id) : run(item);
    if (response === defer) {
      const committed = mixed && effectCount() !== start;
      if (!held && !committed) return stop(item);
      response = held ? notRunReply(id) : lateDeferReply(id);
    }
    if (advise === true && response.error) adviseRetry(response.error);
    if (!notify) replies.push(response);
  }
  return encodeReplies(replies, batch);
}

/**
 * Undefined is a pre-effect deferral. An empty string is a completed notification.
 * A caller that passes a permit is the command line, which refuses a deferral by itself.
 */
export function executeRpc(
  raw: Uint8Array,
  context: unknown = null,
  options: Permit | RpcOptions = {},
  pipe = false,
): string | undefined {
  let request: unknown;
  try {
    request = decode(raw);
  } catch (cause) {
    if (cause instanceof RangeError) return undefined;
    return encode(error(null, -32700, "Parse error"));
  }
  // Read before the caller's environment replaces the process's own.
  const noPython = typeof options !== "function" && vetoesPython(context);
  const judge = typeof options !== "function" && options.judge === true;
  const run = (from: Caller | undefined) =>
    judge ? judged(request, from) : execute(request, from, noPython);
  const caller = resolveCaller(context);
  if (!caller) return run(undefined);
  const extra = typeof options === "function" ? { permit: options } : options;
  return withCallerProcessState(caller, (valid) =>
    run(valid ? { ...caller, pipe, ...extra } : undefined),
  );
}
