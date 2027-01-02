import cli from "../contracts/cli-v1.json" with { type: "json" };
import { blankPathOption } from "./commands/shared/blank-path.ts";
import { helpText, mayColourUsage } from "./commands/shared/help.ts";
import { parseScope } from "./commands/shared/namespace.ts";
import { orchCommandWords } from "./commands/shared/orch-command.ts";
import { record } from "./contracts.ts";
import { strip } from "./core/yaml.ts";
import { directory } from "./rpc-process-state.ts";
import { encodingProblem } from "./slice-router/wire-assets.ts";
import { beforeBatch, beforeEffects } from "./slice-router/wrote.ts";

export type RpcReply = {
  jsonrpc: string;
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: string | undefined };
};

export type BatchStep = {
  action: unknown;
  notify: boolean;
  id: unknown;
  mutation: boolean;
  command?: string | undefined;
  argv?: readonly string[] | undefined;
  /** A keyed call of a durable daemon. Python syncs a batch of them once, at its end. */
  advise?: boolean | undefined;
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

/** Whether TypeScript answers this step in the state before the batch, judged without a write. */
function answersAhead({ action }: BatchStep, deferToken: symbol): boolean {
  if (typeof action !== "function") return true;
  try {
    return beforeEffects(action as () => unknown) !== deferToken;
  } catch {
    // The real run reports a failure of the handler itself.
    return true;
  }
}

/** The flags of a friction row whose answer no other row can change. A row with the same key can: it
 * leaves a receipt that either engine reads. */
const rowFlags = new Set(
  "event ref note repo now surface category severity issue unlinked run-id component idempotency-key"
    .split(" ")
    .map((name) => "--" + name),
);

/** A friction row for a named repository, in the default ledger. */
function plainRow({ command, argv = [] }: BatchStep): boolean {
  const names = argv.map((arg) => arg.split("=")[0] ?? "");
  const at = names.lastIndexOf("--event");
  return (
    command === "log" &&
    (argv[at] === "--event=friction" || argv[at + 1] === "friction") &&
    names.includes("--repo") &&
    !argv.includes("") &&
    !argv.includes("--repo=") &&
    names.every((name) => !name.startsWith("--") || rowFlags.has(name))
  );
}

/**
 * The first step whose answer an earlier write of the batch could change, or whose own write is not
 * a plain row. Rows can follow each other, and `severity` reads nothing that they write.
 */
function findUnsteadyStep(steps: readonly BatchStep[]): BatchStep | undefined {
  let wrote = false;
  return steps.find((item) => {
    const { command = "", mutation, argv = [] } = item;
    const row = plainRow(item);
    const keyed = argv.some((arg) => arg.split("=")[0] === "--idempotency-key");
    if (keyed && (!row || item.advise === true)) return true;
    if (typeof item.action !== "function") return false;
    const reads = wrote ? command === "severity" : !mutation || readOnly.has(command);
    wrote ||= row;
    return !row && !reads;
  });
}

/** The step that keeps a batch with a mutation off TypeScript, found before any step writes. */
export function findBlockedStep(
  steps: readonly BatchStep[],
  deferToken: symbol,
): BatchStep | undefined {
  return (
    steps.find((item) => item.action === deferToken) ??
    findUnsteadyStep(steps) ??
    beforeBatch(() => steps.find((item) => !answersAhead(item, deferToken)))
  );
}

/** Every request of a batch is refused: the step that needs Python, and the rest because of it. */
export function refusedReplies(steps: readonly BatchStep[], blocked: BatchStep): RpcReply[] {
  const label = blocked.command ?? "rpc";
  return steps
    .filter((item) => !item.notify)
    .map((item) => {
      const step = item === blocked ? "step" : "batch includes a step";
      const message =
        `error: ${step} deferred to Python (${label}); action: AO_ALLOW_PYTHON=0 blocks Python fallback for orch ${label}; ` +
        "unset AO_ALLOW_PYTHON or use a supported TypeScript form";
      return { jsonrpc: "2.0", id: item.id, error: { code: -32000, message } };
    });
}

/** The batch already had an effect, so this defer must not hand it to Python. */
export const lateDeferReply = (id: unknown): RpcReply => ({
  jsonrpc: "2.0",
  id,
  error: { code: -32603, message: "Internal error; action: check history before retrying" },
});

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
