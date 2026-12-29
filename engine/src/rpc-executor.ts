import cli from "../contracts/cli-v1.json" with { type: "json" };
import { floatRepr } from "./commands/landing/forge/py-json.ts";
import { blankPathOption } from "./commands/shared/blank-path.ts";
import { helpText, mayColourUsage } from "./commands/shared/help.ts";
import { parseScope } from "./commands/shared/namespace.ts";
import { record } from "./contracts.ts";
import { pythonRegex } from "./parity/regex.ts";
import {
  directory,
  encode,
  deferOptions,
  keyedCommands,
  keyedMutation,
  validFrictionPrefix,
  validKey,
} from "./rpc-idempotency.ts";
import * as slices from "./slice-router/entry.ts";
import { resetWrite, writeGuard } from "./slice-router/wrote.ts";

const sliceA = new Set<string>(slices.SLICE_A_COMMANDS);
const floating = pythonRegex("[.eE]");
const tokens = pythonRegex(
  String.raw`"(?:[^"\x5c]|\x5c.)*"|-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?`,
  "g",
);
const readOnly = new Set(["severity", "classify", "surface", "history", "plan-check", "backlog"]);
const supported = new Set([...readOnly, "scope", "policy", "check", "item", "log", "snapshot"]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
type Permit = (command: string, argv: readonly string[]) => boolean;
type Caller = { cwd: string; env: NodeJS.ProcessEnv; permit?: Permit };
type Reply = { jsonrpc: string; id: unknown; result?: unknown; error?: unknown };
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

function usageError(id: unknown, data: string, caller: Caller): Reply | typeof defer {
  // The isolated Python worker honours NO_COLOR before FORCE_COLOR.
  return (caller.env.NO_COLOR ?? "") === "" && mayColourUsage(caller.env)
    ? defer
    : paramsError(id, data);
}

// Count overflow even behind duplicate keys. Python discards only overflows that
// survive decoding as the immediate id of a top-level request.
function decode(raw: Uint8Array): unknown {
  const text = decoder.decode(raw);
  let rejected = 0;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (!token.startsWith('"') && overflow(token)) rejected++;
  }
  const bad = Symbol();
  const request: unknown = JSON.parse(
    text,
    (_key: string, value: unknown, ctx: { source?: string }) => {
      if (typeof value !== "number") return value;
      const token = ctx.source ?? "";
      if (overflow(token)) return bad;
      if (!Number.isFinite(value)) return nullId;
      return JSON.rawJSON(floating.test(token) ? floatRepr(value) : token === "-0" ? "0" : token);
    },
  );
  const items: unknown[] = Array.isArray(request) ? request : [request];
  for (const item of items) if (record(item) && item.id === bad) rejected--;
  if (rejected !== 0) throw new SyntaxError();
  return request;
}
const nullId = Symbol("integer id outside float range");
function overflow(token: string): boolean {
  return floating.test(token)
    ? !Number.isFinite(Number(token))
    : token.length > 4300 + Number(token.startsWith("-"));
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
  const handler = sliceA.has(command)
    ? slices.dispatchSliceA
    : command === "scope"
      ? slices.dispatchSliceB
      : slices.dispatchSliceC;
  resetWrite();
  try {
    const result = handler(command, argv, { cwd: caller.cwd, route });
    if (result.status === "defer") {
      return writeGuard([command, ...argv]) === undefined ? defer : failure(id);
    }
    const { exitCode: status, stdout, stderr } = result;
    if (status === 2 && stderr.startsWith("usage: ")) return paramsError(id, stderr);
    if (argv.includes("--json"))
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

function skillDirErrorReply(id: unknown, env: NodeJS.ProcessEnv): Reply | undefined {
  try {
    slices.assertSkillDirEnv(env);
    return undefined;
  } catch (err) {
    if (!(err instanceof slices.SkillDirError)) throw err;
    return {
      jsonrpc: "2.0",
      id,
      result: { status: 1, stdout: `action: ${err.message}\n`, stderr: "", writes: false },
    };
  }
}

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
  if (
    typeof command !== "string" ||
    !Object.hasOwn(cli.orch, command) ||
    !validArgs(argv) ||
    (harness !== null && typeof harness !== "string")
  )
    return paramsError(id);
  if (caller.permit?.(command, argv) === false) return defer;
  if (harness?.startsWith("--") === true)
    return paramsError(
      id,
      "usage: orch.py [-h] <command> ...\norch.py: error: argument --harness: expected one argument\n",
    );
  if (deferOptions(argv, harness, method)) return defer;
  if (batch && command === "surface") return defer;
  return commandAction(command, argv, method, id, withHarness(caller, harness));
}

function withHarness(caller: Caller, harness: string | null): Caller {
  if (harness === null || harness.trim() === "") return caller;
  return { cwd: caller.cwd, env: { ...caller.env, AGENT_ORCHESTRATION_HARNESS: harness } };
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
  return command === "snapshot" ? snapshotPathError(argv, id) : undefined;
}

function keyedAction(
  command: string,
  argv: string[],
  caller: Caller,
  id: unknown,
  index: number,
  key: string | undefined,
): Action {
  if (command !== "operator-turn" && !keyedCommands.has(command)) return defer;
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
    const reply = keyedMutation(command, argv.toSpliced(index, separate ? 2 : 1), caller, key);
    if (!reply) return defer;
    if ("result" in reply) return { jsonrpc: "2.0", id, result: reply.result };
    return reply.code === -32603
      ? failure(id)
      : error(id, -32000, "Command could not complete; check inputs and local state");
  };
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
  if (
    key !== undefined &&
    index === 0 &&
    argv.length === (flag === "--idempotency-key" ? 2 : 1) &&
    ["severity", "policy", "check", "log"].includes(command) &&
    !validKey.test(key)
  )
    return error(id, -32000, "Command could not complete; check inputs and local state");
  if (keyed) return keyedAction(command, argv, caller, id, index, key);
  // Even a surface query can record a gate when an index exists.
  if (command === "surface" || !supported.has(command)) return defer;
  return () => invoke(command, argv, id, caller);
}

type Step = { action: Action; notify: boolean; id: unknown; mutation: boolean };
function step(item: unknown, caller: Caller | undefined, batch: boolean): Step {
  const bad = { action: invalid(), notify: false, id: null, mutation: false };
  if (!record(item) || item.jsonrpc !== "2.0" || typeof item.method !== "string") return bad;
  const { id = null, method, params = {} } = item;
  if (id !== null && typeof id !== "string" && !JSON.isRawJSON(id)) return bad;
  if (!caller && !method) return bad;
  const action = caller
    ? ((method === "query" || method === "mutate"
        ? skillDirErrorReply(id, caller.env)
        : undefined) ?? prepare(method, params, id, caller, batch))
    : error(id, -32602, "Invalid cwd");
  return { action, notify: !Object.hasOwn(item, "id"), id, mutation: method === "mutate" };
}

// A handler can still defer after inspecting its host. Until every item can
// be preflighted, never start a mutation alongside another batch item.
function execute(request: unknown, caller: Caller | undefined): string | undefined {
  const batch = Array.isArray(request) && request.length > 0;
  const steps = (batch ? request : [request]).map((item: unknown) => step(item, caller, batch));
  if (steps.some((entry) => entry.action === defer || (steps.length > 1 && entry.mutation)))
    return undefined;
  const replies: Reply[] = [];

  for (const { action, notify, id } of steps) {
    let response: Reply | typeof defer;
    try {
      response = typeof action === "function" ? action() : action;
    } catch {
      response = failure(id);
    }
    if (response === defer) return undefined;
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
  permit?: Permit,
): string | undefined {
  let request: unknown;
  try {
    request = decode(raw);
  } catch (cause) {
    if (cause instanceof RangeError) return undefined;
    return encode(error(null, -32700, "Parse error"));
  }
  const caller = resolveCaller(context);
  const mask = caller?.mask;
  const previous = typeof mask === "number" ? process.umask(mask) : undefined;
  try {
    return execute(request, caller && permit ? { ...caller, permit } : caller);
  } finally {
    if (previous !== undefined) process.umask(previous);
  }
}
