import cli from "../contracts/cli-v1.json" with { type: "json" };
import { blankPathOption } from "./commands/shared/blank-path.ts";
import { helpText, mayColourUsage } from "./commands/shared/help.ts";
import { parseScope } from "./commands/shared/namespace.ts";
import { orchCommandWords } from "./commands/shared/orch-command.ts";
import { record } from "./contracts.ts";
import { strip } from "./core/yaml.ts";
import { directory } from "./rpc-process-state.ts";
import { encodingProblem } from "./slice-router/wire-assets.ts";

export type RpcReply = {
  jsonrpc: string;
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: string | undefined };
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
  method: string,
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
  if (
    command === "probe" &&
    method === "mutate" &&
    blankPathOption(argv, ["--assets", "--catalog", "--ledger"])
  )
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

export function probeRpcScope(
  env: NodeJS.ProcessEnv,
  harness: string,
  argv: readonly string[],
):
  | { env: NodeJS.ProcessEnv; probeBridge: { original: string[]; snapshot: undefined } }
  | undefined {
  if (encodingProblem([harness, ...argv], env) !== undefined || harness.includes("\0")) return;
  const explicit = strip(harness);
  const original = orchCommandWords(harness, ["probe", ...argv]).slice(1);
  return {
    env: explicit === "" ? env : { ...env, AGENT_ORCHESTRATION_HARNESS: explicit },
    probeBridge: { original, snapshot: undefined },
  };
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
