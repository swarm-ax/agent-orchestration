import cli from "../contracts/cli-v1.json" with { type: "json" };
import { blankPathOption } from "./commands/shared/blank-path.ts";
import { helpText, mayColourUsage } from "./commands/shared/help.ts";
import { parseScope } from "./commands/shared/namespace.ts";
import { record } from "./contracts.ts";
import { directory } from "./rpc-process-state.ts";
import { beforeBatch, beforeEffects } from "./slice-router/wrote.ts";

export type RpcReply = {
  jsonrpc: string;
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: string | undefined };
};

export type PreflightStep = {
  action: unknown;
  notify: boolean;
  id: unknown;
  mutation: boolean;
  command?: string | undefined;
  argv?: readonly unknown[] | undefined;
  advise?: boolean | undefined;
  preflight?: (() => boolean) | undefined;
};

type BasicCaller = { cwd: string; env: NodeJS.ProcessEnv; pipe?: boolean; mask?: number };

const readOnly = new Set(["severity", "classify", "surface", "history", "plan-check", "backlog"]);
const paramsError = (id: unknown, data?: string): RpcReply => ({
  jsonrpc: "2.0",
  id,
  error: { code: -32602, message: "Invalid params", data },
});

export function usageError<T>(
  id: unknown,
  data: string,
  caller: BasicCaller,
  deferToken: T,
): RpcReply | T {
  // The isolated Python worker honours NO_COLOR before FORCE_COLOR.
  return (caller.env.NO_COLOR ?? "") === "" && mayColourUsage(caller.env)
    ? deferToken
    : paramsError(id, data);
}

export function admitCommand<T>(
  command: string,
  argv: string[],
  id: unknown,
  caller: BasicCaller,
  deferToken: T,
): RpcReply | boolean | T {
  if (command === "scope") {
    const parsed = parseScope(["scope", ...argv], { cwd: caller.cwd, home: caller.env.HOME });
    if (parsed.status === "handled") return paramsError(id, parsed.stderr);
    if (parsed.status === "defer") return deferToken;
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

function snapshotPathError<T>(
  argv: string[],
  id: unknown,
  deferToken: T,
): RpcReply | T | undefined {
  if (!blankPathOption(argv, ["--out", "--assets", "--repo", "--repo-dir"])) return undefined;
  // Only answer when no earlier option can change argparse's first error.
  const [option, adapter, listing, out] = argv;
  if (
    option !== "--from" ||
    (adapter !== "t3" && adapter !== "codex") ||
    listing === undefined ||
    listing.startsWith("-")
  )
    return deferToken;
  if (
    (out === "--out" && argv.length === 5) ||
    (out?.startsWith("--out=") === true && argv.length === 4)
  )
    return paramsError(id, "--out requires a non-empty path");
  return deferToken;
}

export function parserReply<T>(
  command: string,
  argv: string[],
  id: unknown,
  caller: BasicCaller,
  deferToken: T,
): RpcReply | T | undefined {
  if (argv.includes("--help") || argv.includes("-h")) {
    const stdout = helpText(command, argv, caller.env);
    return stdout === undefined
      ? deferToken
      : { jsonrpc: "2.0", id, result: { status: 0, stdout, stderr: "", writes: false } };
  }
  const flags: readonly string[] = cli.orch[command as keyof typeof cli.orch];
  if (argv.some((arg) => arg.startsWith("--") && !flags.includes(arg.split("=")[0] ?? "")))
    return deferToken;
  if (argv.length === 0 && (command === "item" || command === "plan-check")) {
    const usage =
      command === "item"
        ? helpText("item", ["--help"], caller.env)?.split("\n")[0]
        : "usage: orch.py plan-check <plan.md> [options]";
    return usage === undefined
      ? deferToken
      : usageError(
          id,
          `${usage}\norch.py ${command}: error: the following arguments are required: plan\n`,
          caller,
          deferToken,
        );
  }
  if (command === "snapshot" && argv.length === 0)
    return usageError(
      id,
      "usage: orch.py snapshot [options]\norch.py snapshot: error: the following arguments are required: LISTING\n",
      caller,
      deferToken,
    );
  return command === "snapshot" && caller.pipe !== true
    ? snapshotPathError(argv, id, deferToken)
    : undefined;
}

export function resolveCaller(context: unknown): BasicCaller | undefined {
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

function noPythonText(command: string | undefined, reason: string): string {
  const label = command ?? "rpc";
  return (
    `error: ${reason}\n` +
    `action: AO_ALLOW_PYTHON=0 blocks Python fallback for orch ${label}; unset AO_ALLOW_PYTHON or use a supported TypeScript form\n`
  );
}

function noPythonReply(
  id: unknown,
  command: string | undefined,
  reason: string,
  pipe: boolean,
): RpcReply {
  if (pipe) {
    return {
      jsonrpc: "2.0",
      id,
      result: { status: 1, stdout: "", stderr: noPythonText(command, reason) },
    };
  }
  const label = command ?? "rpc";
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32000,
      message: `error: ${reason}; action: AO_ALLOW_PYTHON=0 blocks Python fallback for orch ${label}; unset AO_ALLOW_PYTHON or use a supported TypeScript form`,
    },
  };
}

/** Read-only check for a batch step before any mutation runs. False means defer to Python. */
function preflightAction(step: PreflightStep, deferToken: symbol): boolean {
  if (step.action === deferToken) return false;
  if (step.preflight !== undefined) return step.preflight();
  if (typeof step.action !== "function") return true;
  const run = step.action as () => unknown;
  try {
    return beforeEffects(run) !== deferToken;
  } catch {
    // A handler error (not a defer) will be reported cleanly by the real run.
    return true;
  }
}

/** Every request of a batch is refused: the step that needs Python, and the rest because of it. */
export function refusedBatchReplies(
  steps: readonly PreflightStep[],
  blocked: PreflightStep,
  pipe: boolean,
): RpcReply[] {
  const { command } = blocked;
  const named = command === undefined ? "" : ` (${command})`;
  return steps
    .filter((item) => !item.notify)
    .map((item) => {
      const reason =
        item === blocked
          ? "step deferred to Python"
          : `batch includes a step deferred to Python${named}`;
      return noPythonReply(item.id, command, reason, pipe);
    });
}

/** A friction row for a named repository, in the default ledger: no other row decides it. */
function plainFriction({ command, argv = [] }: PreflightStep): boolean {
  const names = argv.map((arg) => String(arg).split("=")[0] ?? "");
  const at = names.indexOf("--event");
  return (
    command === "log" &&
    at === names.lastIndexOf("--event") &&
    (argv[at] === "--event=friction" || argv[at + 1] === "friction") &&
    names.includes("--repo") &&
    !argv.includes("") &&
    !argv.includes("--repo=") &&
    !["--ledger", "--assets", "--repo-dir"].some((name) => names.includes(name))
  );
}

/**
 * The first step whose answer an earlier write of the batch could change, or that could defer after
 * it took a lock. Plain friction rows can follow each other, and `severity` reads no state that they
 * write. A snapshot writes to any path, so nothing may follow it. Other writers run on their own.
 */
function findUnsteadyStep(steps: readonly PreflightStep[]): PreflightStep | undefined {
  let wrote = false;
  let closed = false;
  return steps.find((item) => {
    const { command = "", mutation } = item;
    if (typeof item.action !== "function") return false;
    const plain = plainFriction(item);
    const writes = mutation && !readOnly.has(command);
    const last = writes && command === "snapshot";
    if (closed || (wrote ? !plain && command !== "severity" : writes && !plain && !last))
      return true;
    wrote ||= writes;
    closed = last;
    return false;
  });
}

export function findBlockedBatchStep(
  steps: readonly PreflightStep[],
  held: boolean,
  deferToken: symbol,
): PreflightStep | undefined {
  if (held) return undefined;
  const deferred = steps.find((item) => item.action === deferToken);
  if (deferred !== undefined) return deferred;
  if (steps.length > 1 && steps.some((item) => item.mutation))
    return (
      findUnsteadyStep(steps) ??
      beforeBatch(() => steps.find((item) => !preflightAction(item, deferToken)))
    );
  return undefined;
}

export const rangeRefusal = (pipe: boolean): RpcReply =>
  noPythonReply(null, undefined, "request exceeded parser range", pipe);

export const notRunReply = (id: unknown): RpcReply => ({
  jsonrpc: "2.0",
  id,
  error: {
    code: -32000,
    message: "Not run: the batch holds a refused --ref; send this request on its own",
  },
});

export const isValidRpcId = (id: unknown): boolean =>
  id === null || typeof id === "string" || JSON.isRawJSON(id);

/** An earlier step already wrote, so this defer must not hand the batch to Python again. */
export const lateDeferReply = (id: unknown): RpcReply => ({
  jsonrpc: "2.0",
  id,
  error: { code: -32603, message: "Internal error; action: check history before retrying" },
});
