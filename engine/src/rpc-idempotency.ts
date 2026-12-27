import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { admitAssetsMapping } from "./commands/assets/admit.ts";
import { assetsPath, preference } from "./core/assets.ts";
import { opaqueArgument } from "./host/text.ts";
import { encode, fileFlock } from "./idempotency-store.ts";
import { pythonRegex } from "./parity/regex.ts";
import { dispatchSliceC } from "./slice-router/entry.ts";
import { resetWrite, writeGuard } from "./slice-router/wrote.ts";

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
export const keyedCommands: ReadonlySet<string> = new Set(["log"]);
export const validKey = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,128}\Z`);
const flags = new Set(["event", "ref", "note", "repo", "category", "severity", "assets"]);
const nulls =
  "current_harness assets now surface_rule ledger catalog event failure_stage pr_head revert_sha phase claim repo_dir defer_rows closed_issue complexity risk surface provider model effort service_tier reviewer outcome run_id findings unflagged repo ref failure_class role rubric requested effective category severity note component issue";
const retention = pythonRegex(String.raw`^[1-9][0-9]{0,5}\Z`);
const hint = "use a new --idempotency-key after addressing this result";
function parse(command: string, argv: string[], caller: Caller) {
  const ns: Record<string, unknown> = { cmd: command, full: false };
  for (const name of nulls.split(" ")) ns[name] = null;
  for (const name of "if_due ui handback provisional unlinked".split(" ")) ns[name] = false;
  const clean: string[] = [];
  const args = [...argv];
  while (args.length) {
    const token = args.shift() ?? "";
    if (!token.startsWith("--")) return;
    const cut = token.indexOf("=");
    const name = token.slice(2, cut < 0 ? undefined : cut);
    const value = cut < 0 ? args.shift() : token.slice(cut + 1);
    if (
      !flags.has(name) ||
      ns[name] !== null ||
      value === undefined ||
      value.startsWith("-") ||
      !value.trim()
    )
      return;
    opaqueArgument(value, caller.env);
    ns[name] = value;
    if (name !== "assets") clean.push("--" + name, value);
  }
  if (ns.event === "friction") return { ns, clean };
  return;
}
function capture(command: string, args: string[], caller: Caller, ledger: string) {
  resetWrite();
  try {
    const route = {
      env: caller.env,
      assets: { preferences: { runtime: { engine: "ts" } } },
      nativeAvailable: false,
      nodeAvailable: true,
    };
    const answer = dispatchSliceC(command, args, { cwd: caller.cwd, route });
    if (answer.status === "defer") return;
    const { exitCode: status, stdout, stderr } = answer;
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
export function keyedMutation(
  command: string,
  argv: string[],
  caller: Caller,
  key: string,
): ReturnType<typeof fileFlock> {
  try {
    const parsed = parse(command, argv, caller);
    const home = caller.env.HOME;
    if (!parsed || home === undefined || !isAbsolute(home)) return;
    if (!validKey.test(key)) return { code: -32000 };

    const raw = assetsPath(caller.env, home);
    if ([raw, parsed.ns.assets].some(unsafePath)) return;
    const fallback = resolve(caller.cwd, raw);
    const assets =
      typeof parsed.ns.assets === "string" ? resolve(caller.cwd, parsed.ns.assets) : fallback;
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
      capture(command, parsed.clean, { ...caller, env }, ledger),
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
