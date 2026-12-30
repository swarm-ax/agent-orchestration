import cli from "../contracts/cli-v1.json" with { type: "json" };
import { blankPathOption } from "./commands/shared/blank-path.ts";
import { helpText, mayColourUsage } from "./commands/shared/help.ts";
import { parseScope } from "./commands/shared/namespace.ts";
import { decode } from "./commands/shared/rpc-decode.ts";
import { record } from "./contracts.ts";
import {
  hasKey,
  adviseRetry,
  encode,
  deferOptions,
  invalidKeyMessage,
  isDurableFailure,
  keyedCommands,
  validFrictionPrefix,
  validKey,
} from "./rpc-idempotency.ts";
import {
  directory,
  resetWrite,
  withSyncMode,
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

const readOnly = new Set(["severity", "classify", "surface", "history", "plan-check", "backlog"]);
const supported = new Set([...readOnly, "scope", "policy", "check", "item", "log", "snapshot"]);
type RpcOptions = { durable?: boolean | undefined };
type Caller = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  permit?: Permit;
  pipe?: boolean;
} & RpcOptions;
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
const defer = Symbol("defer");
type Action = Reply | typeof defer | (() => Reply | typeof defer);
const invalid = () => error(null, -32600, "Invalid Request");
const failure = (id: unknown) => error(id, -32603, "Internal error");
const paramsError = (id: unknown, data?: string) => error(id, -32602, "Invalid params", data);

function commandError(id: unknown, advise: boolean, detail?: string): Reply {
  const response = error(id, -32000, "Command could not complete; check inputs and local state");
  if (advise && response.error) adviseRetry(response.error, detail);
  return response;
}

function usageError(id: unknown, data: string, caller: Caller): Reply | typeof defer {
  // The isolated Python worker honours NO_COLOR before FORCE_COLOR.
  return (caller.env.NO_COLOR ?? "") === "" && mayColourUsage(caller.env)
    ? defer
    : paramsError(id, data);
}

function admit(
  command: string,
  argv: string[],
  id: unknown,
  caller: Caller,
): Reply | boolean | typeof defer {
  if (command === "scope") {
    const parsed = parseScope(["scope", ...argv], { cwd: caller.cwd, home: caller.env.HOME });
    if (parsed.status === "handled") return paramsError(id, parsed.stderr);
    if (parsed.status === "defer") return defer;
    const ns = parsed.namespace;
    return ns.ref === null && ns.author === null && ns.author_role === null;
  }
  if (command === "board")
    return (
      argv.includes("--json") &&
      !argv.some((arg) =>
        ["--nudge", "--publish", "--ack-version", "--reconcile", "--forge-repo"].includes(
          arg.split("=")[0] ?? "",
        ),
      )
    );
  return readOnly.has(command);
}

function invoke(
  command: string,
  argv: string[],
  id: unknown,
  caller: Caller,
): Reply | typeof defer {
  const route = {
    env: caller.env,
    assets: { preferences: { runtime: { engine: "ts" } } },
    nativeAvailable: false,
    nodeAvailable: true,
  };
  const handler = rpcHandler(command);
  resetWrite();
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

function pipeKeyedHelp(
  command: string,
  argv: readonly string[],
  id: unknown,
  caller: Caller,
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

function pipeRefusal(id: unknown, message: string): Reply {
  return {
    jsonrpc: "2.0",
    id,
    result: { status: 1, stdout: "action: " + message + "\n", stderr: "" },
  };
}

function pipeSnapshotBlankPath(
  command: string,
  argv: string[],
  id: unknown,
  caller: Caller,
  keyed: boolean,
): Action | undefined {
  if (
    caller.pipe !== true ||
    command !== "snapshot" ||
    !blankPathOption(argv, ["--out", "--assets", "--repo", "--repo-dir"])
  )
    return undefined;
  if (!keyed) return () => invoke(command, argv, id, caller);
  const taken = takeKey(argv, false);
  if (!taken) return defer;
  return () => {
    const out = invoke(command, taken.rest, id, caller);
    return typeof out === "object" &&
      "result" in out &&
      record(out.result) &&
      out.result.status === 1 &&
      typeof out.result.stdout === "string" &&
      out.result.stdout.startsWith("error: ")
      ? out
      : defer;
  };
}

function snapshotPathError(argv: string[], id: unknown): Reply | typeof defer | undefined {
  if (!blankPathOption(argv, ["--out", "--assets", "--repo", "--repo-dir"])) return undefined;
  // Only answer when no earlier option can change argparse's first error.
  const [option, adapter, listing, out] = argv;
  if (
    option !== "--from" ||
    (adapter !== "t3" && adapter !== "codex") ||
    listing === undefined ||
    listing.startsWith("-")
  )
    return defer;
  if (
    (out === "--out" && argv.length === 5) ||
    (out?.startsWith("--out=") === true && argv.length === 4)
  )
    return paramsError(id, "--out requires a non-empty path");
  return defer;
}

function parserReply(
  command: string,
  argv: string[],
  id: unknown,
  caller: Caller,
): Reply | typeof defer | undefined {
  if (argv.includes("--help") || argv.includes("-h")) {
    const stdout = helpText(command, argv, caller.env);
    return stdout === undefined
      ? defer
      : { jsonrpc: "2.0", id, result: { status: 0, stdout, stderr: "", writes: false } };
  }
  const flags: readonly string[] = cli.orch[command as keyof typeof cli.orch];
  if (argv.some((arg) => arg.startsWith("--") && !flags.includes(arg.split("=")[0] ?? "")))
    return defer;
  if (argv.length === 0 && (command === "item" || command === "plan-check")) {
    const usage =
      command === "item"
        ? helpText("item", ["--help"], caller.env)?.split("\n")[0]
        : "usage: orch.py plan-check <plan.md> [options]";
    return usage === undefined
      ? defer
      : usageError(
          id,
          `${usage}\norch.py ${command}: error: the following arguments are required: plan\n`,
          caller,
        );
  }
  if (command === "snapshot" && argv.length === 0)
    return usageError(
      id,
      "usage: orch.py snapshot [options]\norch.py snapshot: error: the following arguments are required: LISTING\n",
      caller,
    );
  return command === "snapshot" && caller.pipe !== true ? snapshotPathError(argv, id) : undefined;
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
    const reply = rpcMutation(command, rest, caller, key);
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

function invalidSoleKey(
  command: string,
  argv: readonly string[],
  id: unknown,
  caller: Caller,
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
  return caller.pipe === true
    ? pipeRefusal(id, invalidKeyMessage)
    : commandError(id, caller.durable === true, invalidKeyMessage);
}

function pipeBoardAction(
  command: string,
  argv: string[],
  id: unknown,
  caller: Caller,
): Action | undefined {
  if (caller.pipe !== true || command !== "board") return undefined;
  return admit(command, argv, id, caller) === true
    ? () => invoke(command, argv, id, caller)
    : undefined;
}

function commandAction(
  command: string,
  argv: string[],
  method: string,
  id: unknown,
  caller: Caller,
): Action {
  const answer = parserReply(command, argv, id, caller);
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
    );
  if (method === "query") {
    const allowed = admit(command, argv, id, caller);
    if (typeof allowed !== "boolean") return allowed;
    if (!allowed || keyed) return error(id, -32602, "Use mutate for commands that can write state");
  }
  const blankSnapshot = pipeSnapshotBlankPath(command, argv, id, caller, keyed);
  if (blankSnapshot !== undefined) return blankSnapshot;
  const badKey = invalidSoleKey(command, argv, id, caller, index, flag, key);
  if (badKey !== undefined) return badKey;
  if (keyed) return keyedAction(command, argv, caller, id, index, key);
  const board = pipeBoardAction(command, argv, id, caller);
  if (board !== undefined) return board;
  // Even a surface query can record a gate when an index exists.
  if (command === "surface" || !supported.has(command)) return defer;
  return () => invoke(command, argv, id, caller);
}

type Step = { action: Action; notify: boolean; id: unknown; mutation: boolean; advise?: boolean };
function step(item: unknown, caller: Caller | undefined, batch: boolean): Step {
  const bad = { action: invalid(), notify: false, id: null, mutation: false };
  if (!record(item) || item.jsonrpc !== "2.0" || typeof item.method !== "string") return bad;
  const { id = null, method, params = {} } = item;
  if (id !== null && typeof id !== "string" && !JSON.isRawJSON(id)) return bad;
  if (!caller && !method) return bad;
  const action = caller
    ? prepare(method, params, id, caller, batch)
    : error(id, -32602, "Invalid cwd");
  const mutation = method === "mutate" && !(typeof action === "object" && refused.has(action));
  const advise =
    caller?.durable === true && method === "mutate" && record(params) && hasKey(params.argv);
  return { action, notify: !Object.hasOwn(item, "id"), id, mutation, advise };
}

const notRun = (id: unknown): Reply =>
  error(id, -32000, "Not run: the batch holds a refused --ref; send this request on its own");

// A handler can still defer after inspecting its host. Until every item can
// be preflighted, never start a mutation alongside another batch item.
function execute(request: unknown, caller: Caller | undefined): string | undefined {
  const batch = Array.isArray(request) && request.length > 0;
  const steps = (batch ? request : [request]).map((item: unknown) => step(item, caller, batch));
  const held = steps.some(({ action }) => typeof action === "object" && refused.has(action));
  const blocked = steps.some((e) => e.action === defer || (steps.length > 1 && e.mutation));
  if (blocked && !held) return undefined;
  const replies: Reply[] = [];

  for (const { action, notify, id, mutation, advise } of steps) {
    let response: Reply | typeof defer;
    try {
      const unsafe = held && (mutation || action === defer);
      response = unsafe ? notRun(id) : typeof action === "function" ? action() : action;
    } catch {
      response = failure(id);
    }
    if (response === defer) {
      if (!held) return undefined;
      response = notRun(id);
    }
    if (advise === true && response.error) adviseRetry(response.error);
    if (!notify) replies.push(response);
  }
  return replies.length === 0 ? "" : encode(batch ? replies : replies[0]);
}

function resolveCaller(context: unknown): (Caller & { mask?: number }) | undefined {
  const ctx = context === null ? {} : context;
  if (!record(ctx) || Object.keys(ctx).some((key) => !["env", "umask", "cwd"].includes(key)))
    return undefined;
  const cwd = directory(ctx.cwd);
  if (cwd === undefined) return undefined;
  const { env, umask: mask } = ctx;
  if (env === undefined && mask === undefined) return { cwd, env: process.env };
  if (!record(env) || typeof mask !== "number" || !Number.isInteger(mask) || mask < 0 || mask > 511)
    return undefined;
  if (
    !Object.entries(env).every(
      ([key, v]) =>
        key !== "" &&
        !key.includes("=") &&
        !key.includes("\0") &&
        typeof v === "string" &&
        !v.includes("\0"),
    )
  )
    return undefined;
  return { cwd, env: env as NodeJS.ProcessEnv, mask };
}

/** Undefined is a pre-effect deferral. An empty string is a completed notification. */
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
  const caller = resolveCaller(context);
  if (!caller) return execute(request, undefined);
  const extra = typeof options === "function" ? { permit: options } : options;
  return withCallerProcessState(caller, (valid) =>
    execute(request, valid ? { ...caller, pipe, ...extra } : undefined),
  );
}
