import cli from "../contracts/cli-v1.json" with { type: "json" };
import { blankPathOption } from "./commands/shared/blank-path.ts";
import { helpText, mayColourUsage } from "./commands/shared/help.ts";
import { parseScope } from "./commands/shared/namespace.ts";
import { record } from "./contracts.ts";
import { directory } from "./rpc-process-state.ts";
import { beforeEffects } from "./slice-router/wrote.ts";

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

export function refusedBatchReplies(
  steps: readonly PreflightStep[],
  blockedCommand: string | undefined,
  reason: string,
  pipe: boolean,
  deferToken: symbol,
): RpcReply[] {
  const replies: RpcReply[] = [];
  for (const item of steps) {
    if (item.notify) continue;
    const isBlocked = item.action === deferToken;
    const stepReason = isBlocked
      ? reason
      : blockedCommand === undefined
        ? "batch includes a step deferred to Python"
        : `batch includes a step deferred to Python (${blockedCommand})`;
    replies.push(
      noPythonReply(item.id, isBlocked ? item.command : blockedCommand, stepReason, pipe),
    );
  }
  return replies;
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
    return steps.find((item) => !preflightAction(item, deferToken));
  return undefined;
}

export function resolveRangeError<T>(
  context: unknown,
  options: { noPython?: boolean | undefined; onRefuse?: (() => void) | undefined },
  pipe: boolean,
  deferToken: T,
): RpcReply | T {
  const noPython =
    options.noPython === true ||
    (record(context) && record(context.env)
      ? context.env.AO_ALLOW_PYTHON === "0"
      : process.env.AO_ALLOW_PYTHON === "0");
  if (!noPython) return deferToken;
  options.onRefuse?.();
  return noPythonReply(null, undefined, "request exceeded parser range", pipe);
}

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

export function handleDeferredStep<T>(
  item: PreflightStep,
  held: boolean,
  committed: boolean,
  caller:
    | { noPython?: boolean | undefined; pipe?: boolean; onRefuse?: (() => void) | undefined }
    | undefined,
  deferToken: T,
  advise: (error: { code: number; message: string }, detail?: string) => void,
): RpcReply | T {
  if (held) return notRunReply(item.id);
  if (committed) {
    caller?.onRefuse?.();
    const response: RpcReply = {
      jsonrpc: "2.0",
      id: item.id,
      error: { code: -32603, message: "Internal error" },
    };
    if (response.error) advise(response.error, "check history before retrying");
    return response;
  }
  if (caller?.noPython === true) {
    caller.onRefuse?.();
    return noPythonReply(item.id, item.command, "step deferred to Python", caller.pipe === true);
  }
  return deferToken;
}
