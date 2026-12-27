import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { admitAssetsMapping } from "./commands/assets/admit.ts";
import { parseKeyedArgs, type KeyedArgs } from "./commands/rpc-key-args.ts";
import { assetsPath, preference } from "./core/assets.ts";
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
export const keyedCommands: ReadonlySet<string> = new Set(["log", "item"]);
export const validKey = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,128}\Z`);
const retention = pythonRegex(String.raw`^[1-9][0-9]{0,5}\Z`);
const hint = "use a new --idempotency-key after addressing this result";
function capture(command: string, parsed: KeyedArgs, caller: Caller, ledger: string) {
  const args = parsed.clean;
  resetWrite();
  try {
    const route = {
      env: caller.env,
      assets: { preferences: { runtime: { engine: "ts" } } },
      nativeAvailable: false,
      nodeAvailable: true,
    };
    const answer = parsed.refusal ?? dispatchSliceC(command, args, { cwd: caller.cwd, route });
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

export function keyedMutation(
  command: string,
  argv: string[],
  caller: Caller,
  key: string,
): ReturnType<typeof fileFlock> {
  try {
    const parsed = parseKeyedArgs(command, argv, caller.env);
    const home = caller.env.HOME;
    if (!parsed || home === undefined || !isAbsolute(home)) return;
    if (!validKey.test(key)) return { code: -32000 };

    const raw = assetsPath(caller.env, home);
    if ([raw, parsed.ns.assets].some(unsafePath)) return;
    const fallback = resolve(caller.cwd, raw);
    const assets =
      typeof parsed.ns.assets === "string" ? resolve(caller.cwd, parsed.ns.assets) : fallback;
    // The item handler sees the selected assets as its default and cannot carry
    // a different --assets path into the follow-up command saved in the receipt.
    if (command === "item" && assets !== fallback) return;
    for (const path of new Set([assets, fallback])) {
      if (!fs.existsSync(path)) continue;
      const info = fs.statSync(path);
      if (!info.isFile() || info.size > 1048576) return;
      const text = fs.readFileSync(path, "utf8");
      if (text.includes("durability")) {
        const setting = preference(admitAssetsMapping(text), "daemon.durability");
        if (setting !== undefined && setting !== "off") return;
      }
    }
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
    if (!retention.test(days)) return { code: -32000 };
    return fileFlock(root, key, Number(days), { ledger, fingerprint }, () =>
      capture(command, parsed, { ...caller, env }, ledger),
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
