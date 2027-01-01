import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { parseKeyedArgs, type KeyedArgs } from "./commands/rpc-key-args.ts";
import { assetsPath } from "./core/assets.ts";
import { durability, physical } from "./idempotency-durable.ts";
import {
  encode,
  isDurableFailure,
  type Completion,
  type IdempotencyBackend,
  type Outcome,
  type Revalidate,
} from "./idempotency-sqlite.ts";
import { askNewKey, invalidKeyMessage, validKey, validRetention } from "./rpc-key-validation.ts";
import { dispatchSliceC } from "./slice-router/slice-c.ts";
import {
  recordedOutputs,
  rehearse,
  resetWrite,
  writeGuard,
  writeTarget,
} from "./slice-router/wrote.ts";

export { askNewKey, encode, invalidKeyMessage, isDurableFailure, validKey };

export type KeyedCaller = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  durable?: boolean | undefined;
  pipe?: boolean;
};
type Caller = KeyedCaller;
type Dispatched =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };
/** Runs the handler with the environment that names the selected assets. */
export type KeyedRun = (command: string, args: readonly string[], caller: Caller) => Dispatched;
/** A gate command: its `vars(args)`, its run behind the reservation and its check of a stored result. */
export type KeyedGate = {
  ns: Record<string, unknown>;
  run: (ledger: string) => Completion | undefined;
  revalidate: Revalidate;
  admit?: (() => boolean) | undefined;
};
/** What needs the directory that holds the store: a first run, or also the check of a stored result. */
const BESIDE: Readonly<Record<string, "run" | "always">> = {
  log: "run",
  "dispatch-check": "run",
  "review-round": "run",
  "land-check": "always",
};
export const keyedCommands: ReadonlySet<string> = new Set(["log", "item"]);
function capture(
  command: string,
  parsed: KeyedArgs,
  caller: Caller,
  ledger: string,
  run: KeyedRun,
) {
  const args = parsed.clean;
  resetWrite();
  try {
    const answer = parsed.refusal ?? run(command, args, caller);
    if (answer.status === "defer") return;
    const { exitCode: status, stdout, stderr } = answer;
    if (status === 0 && command === "item") {
      const path = writeTarget();
      if (path === undefined) return;
      return {
        result: { status, stdout, stderr },
        streams: [],
        files: [{ path, transient: false }],
      };
    }
    if (status === 0) {
      const files = recordedOutputs().map((path) => ({ path, transient: false }));
      return { result: { status, stdout, stderr }, streams: [ledger], files };
    }
    if (writeGuard([command, ...args]) !== undefined) return;
    return { result: { status, stdout: askNewKey(stdout), stderr }, streams: [], files: [] };
  } finally {
    resetWrite();
  }
}
function unsafePath(path: unknown) {
  return (
    typeof path === "string" &&
    (path.split("/").includes("..") || path.endsWith("/") || path.endsWith("/."))
  );
}

// Only diagnose a missing --note value when earlier arguments are understood.
export function validFrictionPrefix(argv: string[], env: NodeJS.ProcessEnv): boolean {
  try {
    return parseKeyedArgs("log", argv, env) !== undefined;
  } catch {
    return false;
  }
}

/** A durable daemon pins the barrier. Non-durable RPC defers on any `on` assets, matching base. */
function syncsAlone(
  assets: string,
  fallback: string,
  pinned: boolean | undefined,
  cli: boolean,
): boolean | undefined {
  let durable = pinned === true;
  for (const path of new Set([fallback, assets])) {
    if (!fs.existsSync(path)) continue;
    const info = fs.statSync(path);
    if (!info.isFile() || info.size > 1048576) return undefined;
    if (durable || (cli && path !== fallback)) continue;
    const setting = durability(path);
    if (pinned === undefined && path === fallback && setting === "on") durable = true;
    else if (setting !== "off") return undefined;
  }
  return durable;
}

/** A stored queue operation is checked at the forge and writes nothing beside the store. A first one
 * is Python's anyway, and `operator-turn` also names an operation. */
const besideOf = (command: string, ns: KeyedArgs["ns"]) =>
  (ns.operation ?? ns.clear_followup ?? null) === null ? BESIDE[command] : undefined;

const runSliceC: KeyedRun = (command, args, { cwd, env }) =>
  dispatchSliceC(command, args, {
    cwd,
    route: {
      env,
      assets: { preferences: { runtime: { engine: "ts" } } },
      nativeAvailable: false,
      nodeAvailable: true,
    },
  });

export type BackendSelector = (env: NodeJS.ProcessEnv, root: string) => IdempotencyBackend;

/** `cli` is the direct CLI's own dispatch; without it the call comes from an RPC worker. Both paths
 * can pass a gate with its own handler. */
export function keyedMutation(
  command: string,
  argv: string[],
  caller: Caller,
  key: string,
  selectBackend: BackendSelector,
  cli?: KeyedRun,
  gate?: KeyedGate,
): Outcome {
  try {
    const parsed: KeyedArgs | undefined = gate
      ? { ns: gate.ns, clean: argv }
      : parseKeyedArgs(command, argv, caller.env);
    const home = caller.env.HOME;
    if (!parsed || home === undefined || !isAbsolute(home)) return;
    if (!validKey.test(key)) return { code: -32000, message: invalidKeyMessage };

    const raw = assetsPath(caller.env, home);
    const named = parsed.ns.ledger;
    if ([raw, parsed.ns.assets, named].some(unsafePath)) return;
    const fallback = resolve(caller.cwd, raw);
    const assets =
      typeof parsed.ns.assets === "string" ? resolve(caller.cwd, parsed.ns.assets) : fallback;
    // The item handler sees the selected assets as its default and cannot carry
    // a different --assets path into the follow-up command saved in the receipt.
    if (command === "item" && assets !== fallback) return;
    const durable = syncsAlone(assets, fallback, caller.durable, cli !== undefined);
    if (durable === undefined) return;
    const root = join(dirname(physical(assets)), ".idempotency");
    const ledger = physical(
      typeof named === "string"
        ? resolve(caller.cwd, named)
        : join(dirname(assets), "ledger.jsonl"),
    );
    const sorted = Object.fromEntries(
      Object.entries(parsed.ns).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    const fingerprint = createHash("sha256")
      .update(encode([caller.cwd, sorted]))
      .digest("hex");
    const days = caller.env.AO_IDEMPOTENCY_RETENTION_DAYS ?? "7";
    const env = { ...caller.env, AGENT_ORCHESTRATION_ASSETS: assets };
    if (!validRetention.test(days))
      return {
        code: -32000,
        message: "set AO_IDEMPOTENCY_RETENTION_DAYS to a positive whole number of days and retry",
      };
    const run = cli ?? runSliceC;
    // Rule #3000: decide deterministic defers read-only before mkdir/lock on fresh keys. Nothing is
    // left to Python later. Gates own their own admission callback.
    const admit = gate
      ? gate.admit
      : () =>
          parsed.refusal !== undefined ||
          rehearse(() => run(command, parsed.clean, { ...caller, env }))?.status !== "defer";
    const backend = selectBackend(caller.env, root);
    return backend(
      root,
      key,
      Number(days),
      { fingerprint, ledger },
      () => (gate ? gate.run(ledger) : capture(command, parsed, { ...caller, env }, ledger, run)),
      {
        durable: durable ? { cwd: caller.cwd, env: caller.env } : undefined,
        revalidate: gate?.revalidate,
        admit,
        beside: besideOf(command, parsed.ns),
      },
    );
  } catch {
    return undefined;
  }
}

export function deferOptions(argv: string[], harness: string | null, method: string): boolean {
  if (harness?.startsWith("-") === true) return true;
  return (
    method === "mutate" &&
    (harness !== null || argv.includes("--help") || argv.includes("-h")) &&
    hasKey(argv)
  );
}

export function hasKey(argv: unknown): boolean {
  return (
    Array.isArray(argv) &&
    argv.some(
      (arg: unknown) => typeof arg === "string" && arg.split("=")[0] === "--idempotency-key",
    )
  );
}

export function adviseRetry(error: { code: number; message: string }, detail?: string): void {
  if (error.message.includes("; action: ")) return;
  error.message +=
    "; action: " +
    (detail ??
      (error.code === -32602
        ? "correct the command and its arguments, then retry"
        : "check whether the mutation ran before retrying"));
}
