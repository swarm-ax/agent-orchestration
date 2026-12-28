import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { parseKeyedArgs, type KeyedArgs } from "./commands/rpc-key-args.ts";
import { assetsPath } from "./core/assets.ts";
import { durability } from "./idempotency-durable.ts";
import { encode, fileFlock } from "./idempotency-store.ts";
import { pythonRegex } from "./parity/regex.ts";
import { dispatchSliceC } from "./slice-router/entry.ts";
import { resetWrite, writeGuard, writeTarget } from "./slice-router/wrote.ts";

export { encode };

export function directory(cwd: unknown): string | undefined {
  if (cwd === undefined || cwd === null) return process.cwd();
  if (typeof cwd !== "string" || !cwd || !cwd.isWellFormed()) return undefined;
  try {
    fs.accessSync(cwd, fs.constants.X_OK);
    if (fs.statSync(cwd).isDirectory()) return fs.realpathSync.native(cwd);
  } catch {
    return undefined;
  }
  return undefined;
}

type Caller = { cwd: string; env: NodeJS.ProcessEnv };
type Dispatched =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };
/** Runs the handler with the environment that names the selected assets. */
export type KeyedRun = (command: string, args: readonly string[], caller: Caller) => Dispatched;
export const keyedCommands: ReadonlySet<string> = new Set(["log", "item"]);
export const validKey = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,128}\Z`);
const retention = pythonRegex(String.raw`^[1-9][0-9]{0,5}\Z`);
const hint = "use a new --idempotency-key after addressing this result";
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
    if (status === 0) return { result: { status, stdout, stderr }, streams: [ledger], files: [] };
    if (writeGuard([command, ...args]) !== undefined) return;
    const lines = stdout.replaceAll(pythonRegex(String.raw`\n+\Z`, "g"), "").split("\n");
    const last = lines.at(-1) ?? "";
    const text =
      last.startsWith("action: ") || last.includes("; action: ")
        ? lines.join("\n") + "; "
        : stdout + "action: ";
    return { result: { status, stdout: text + hint + "\n", stderr }, streams: [], files: [] };
  } finally {
    resetWrite();
  }
}
function physical(path: string): string {
  if (fs.lstatSync(path, { throwIfNoEntry: false }) !== undefined)
    return fs.realpathSync.native(path);
  const parent = dirname(path);
  return parent === path ? path : join(physical(parent), path.slice(parent.length));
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

/**
 * Whether this call syncs its own writes under `durability: on`; `undefined` leaves it to Python. An
 * RPC worker shares the daemon group's syncs, so only the direct CLI does.
 */
function syncsAlone(assets: string, fallback: string, cli: boolean): boolean | undefined {
  let durable = false;
  for (const path of new Set([assets, fallback])) {
    if (!fs.existsSync(path)) continue;
    const info = fs.statSync(path);
    if (!info.isFile() || info.size > 1048576) return undefined;
    // Python's CLI reads durability from the default assets, not from --assets.
    if (cli && path !== fallback) continue;
    const setting = durability(path);
    if (cli && setting === "on") durable = true;
    else if (setting !== "off") return undefined;
  }
  return durable;
}

const runSliceC: KeyedRun = (command, args, { cwd, env }) => {
  const assets = { preferences: { runtime: { engine: "ts" } } };
  const route = { env, assets, nativeAvailable: false, nodeAvailable: true };
  return dispatchSliceC(command, args, { cwd, route });
};

/** `cli` is the direct CLI's own dispatch; without it the call comes from an RPC worker. */
export function keyedMutation(
  command: string,
  argv: string[],
  caller: Caller,
  key: string,
  cli?: KeyedRun,
): ReturnType<typeof fileFlock> {
  try {
    const parsed = parseKeyedArgs(command, argv, caller.env);
    const home = caller.env.HOME;
    if (!parsed || home === undefined || !isAbsolute(home)) return;
    if (!validKey.test(key))
      return {
        code: -32000,
        message:
          "pass a 1\u2013128 character --idempotency-key using letters, digits, '.', '_', ':' or '-'",
      };

    const raw = assetsPath(caller.env, home);
    if ([raw, parsed.ns.assets].some(unsafePath)) return;
    const fallback = resolve(caller.cwd, raw);
    const assets =
      typeof parsed.ns.assets === "string" ? resolve(caller.cwd, parsed.ns.assets) : fallback;
    // The item handler sees the selected assets as its default and cannot carry
    // a different --assets path into the follow-up command saved in the receipt.
    if (command === "item" && assets !== fallback) return;
    const durable = syncsAlone(assets, fallback, cli !== undefined);
    if (durable === undefined) return;
    const root = join(dirname(physical(assets)), ".idempotency");
    const ledger = physical(join(dirname(assets), "ledger.jsonl"));
    const sorted = Object.fromEntries(
      Object.entries(parsed.ns).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    const fingerprint = createHash("sha256")
      .update(encode([caller.cwd, sorted]))
      .digest("hex");
    const days = caller.env.AO_IDEMPOTENCY_RETENTION_DAYS ?? "7";
    const env = { ...caller.env, AGENT_ORCHESTRATION_ASSETS: assets };
    if (!retention.test(days))
      return {
        code: -32000,
        message: "set AO_IDEMPOTENCY_RETENTION_DAYS to a positive whole number of days and retry",
      };
    return fileFlock(
      root,
      key,
      Number(days),
      { ledger, fingerprint },
      () => capture(command, parsed, { ...caller, env }, ledger, cli ?? runSliceC),
      durable ? caller : undefined,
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
    argv.some((arg) => arg.split("=")[0] === "--idempotency-key")
  );
}
