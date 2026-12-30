import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { parseKeyedArgs, type KeyedArgs } from "./commands/rpc-key-args.ts";
import { assetsPath } from "./core/assets.ts";
import { durability, physical } from "./idempotency-durable.ts";
import {
  encode,
  fileFlock,
  isDurableFailure,
  isValidReceiptFile,
  type Completion,
  type Revalidate,
} from "./idempotency-store.ts";
import { askNewKey, invalidKeyMessage, validKey, validRetention } from "./rpc-key-validation.ts";
import { dispatchSliceC } from "./slice-router/entry.ts";
import {
  beforeEffects,
  recordedOutputs,
  resetWrite,
  writeGuard,
  writeTarget,
} from "./slice-router/wrote.ts";

export { askNewKey, encode, invalidKeyMessage, isDurableFailure, validKey };

type Caller = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  durable?: boolean | undefined;
  pipe?: boolean;
};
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

const runSliceC: KeyedRun = (command, args, { cwd, env }) => {
  const assets = { preferences: { runtime: { engine: "ts" } } };
  const route = { env, assets, nativeAvailable: false, nodeAvailable: true };
  return dispatchSliceC(command, args, { cwd, route });
};

type ResolvedKeyed = {
  parsed: KeyedArgs;
  root: string;
  path: string;
  ledger: string;
  days: number;
  fingerprint: string;
  durable: boolean;
  env: NodeJS.ProcessEnv;
  run: KeyedRun;
};

function resolveKeyed(
  command: string,
  argv: string[],
  caller: Caller,
  key: string,
  cli?: KeyedRun,
  gate?: KeyedGate,
): ResolvedKeyed | { code: -32000 | -32603; message: string } | undefined {
  const parsed: KeyedArgs | undefined = gate
    ? { ns: gate.ns, clean: argv }
    : parseKeyedArgs(command, argv, caller.env);
  const home = caller.env.HOME;
  if (!parsed || home === undefined || !isAbsolute(home)) return undefined;
  if (!validKey.test(key)) return { code: -32000, message: invalidKeyMessage };

  const raw = assetsPath(caller.env, home);
  const named = parsed.ns.ledger;
  if ([raw, parsed.ns.assets, named].some(unsafePath)) return undefined;
  const fallback = resolve(caller.cwd, raw);
  const assets =
    typeof parsed.ns.assets === "string" ? resolve(caller.cwd, parsed.ns.assets) : fallback;
  // The item handler sees the selected assets as its default and cannot carry
  // a different --assets path into the follow-up command saved in the receipt.
  if (command === "item" && assets !== fallback) return undefined;
  const durable = syncsAlone(assets, fallback, caller.durable, cli !== undefined);
  if (durable === undefined) return undefined;
  const root = join(dirname(physical(assets)), ".idempotency");
  const ledger = physical(
    typeof named === "string" ? resolve(caller.cwd, named) : join(dirname(assets), "ledger.jsonl"),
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
  const path = join(root, createHash("sha256").update(key).digest("hex") + ".json");
  return {
    parsed,
    root,
    path,
    ledger,
    days: Number(days),
    fingerprint,
    durable,
    env,
    run: cli ?? runSliceC,
  };
}

/** Read-only check for batch admission: true means TS can answer (result or error), false means defer. */
export function preflightKeyed(
  command: string,
  argv: string[],
  caller: Caller,
  key: string,
): boolean {
  try {
    const resolved = resolveKeyed(command, argv, caller, key);
    if (resolved === undefined) return false;
    if ("code" in resolved) return true;
    fs.accessSync("/usr/bin/flock", fs.constants.X_OK);
    const rootInfo = fs.lstatSync(resolved.root, { throwIfNoEntry: false });
    if (rootInfo !== undefined) {
      if (rootInfo.isFile()) return true;
      if (!rootInfo.isDirectory()) return false;
    }
    const existing = fs.lstatSync(resolved.path, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (!existing.isFile()) return false;
      return isValidReceiptFile(resolved.path);
    }
    return (
      resolved.parsed.refusal !== undefined ||
      beforeEffects(() =>
        resolved.run(command, resolved.parsed.clean, {
          ...caller,
          env: { ...resolved.env, AO_LEDGER_CACHE: "0" },
        }),
      )?.status !== "defer"
    );
  } catch {
    return false;
  }
}

/** `cli` is the direct CLI's own dispatch; without it the call comes from an RPC worker. Both paths
 * can pass a gate with its own handler. */
export function keyedMutation(
  command: string,
  argv: string[],
  caller: Caller,
  key: string,
  cli?: KeyedRun,
  gate?: KeyedGate,
): ReturnType<typeof fileFlock> {
  try {
    const resolved = resolveKeyed(command, argv, caller, key, cli, gate);
    if (resolved === undefined || "code" in resolved) return resolved;
    const { parsed, root, ledger, days, fingerprint, durable, env, run } = resolved;
    // Rule #3000: decide deterministic defers read-only before mkdir/lock on fresh pipe keys.
    // Non-pipe RPC keeps base lock semantics; gates own their own admission callback.
    const admit = gate
      ? gate.admit
      : caller.pipe === true
        ? () =>
            parsed.refusal !== undefined ||
            beforeEffects(() =>
              run(command, parsed.clean, { ...caller, env: { ...env, AO_LEDGER_CACHE: "0" } }),
            )?.status !== "defer"
        : undefined;
    return fileFlock(
      root,
      key,
      days,
      { fingerprint, ledger },
      () => (gate ? gate.run(ledger) : capture(command, parsed, { ...caller, env }, ledger, run)),
      { durable: durable ? caller : undefined, revalidate: gate?.revalidate, admit },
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
