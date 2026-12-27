import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { admitAssetsMapping } from "./commands/assets/admit.ts";
import { refuseKeyedAcquire } from "./commands/ops/operator-turn.ts";
import { MODES } from "./commands/plans/item-threads.ts";
import { assetsPath, preference } from "./core/assets.ts";
import { opaqueArgument } from "./host/text.ts";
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
const logFlags = new Set(["event", "ref", "note", "repo", "category", "severity", "assets"]);
const logNulls =
  "surface_rule ledger catalog event failure_stage pr_head revert_sha phase claim repo_dir defer_rows closed_issue complexity risk surface provider model effort service_tier reviewer outcome run_id findings unflagged repo ref failure_class role rubric requested effective category severity note component issue";
const retention = pythonRegex(String.raw`^[1-9][0-9]{0,5}\Z`);
const hint = "use a new --idempotency-key after addressing this result";
const slug = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9_-]{0,62}\Z`);
const ascii = pythonRegex(String.raw`^[\x01-\x7f]*\Z`);
const integer = pythonRegex(String.raw`^[+-]?[0-9]{1,15}\Z`);
const itemFlags = new Set(["state", "note", "assets"]);
const turnFlags = new Set([
  "resource",
  "owner",
  "operation",
  "fingerprint",
  "ttl-seconds",
  "assets",
]);

function parse(command: string, argv: string[], caller: Caller) {
  const ns: Record<string, unknown> = { cmd: command, full: false };
  const args = [...argv];
  let nulls = logNulls;
  let booleans = "if_due ui handback provisional unlinked";
  let flags = logFlags;
  if (command === "item") {
    const [plan = "", item = ""] = args.splice(0, 2);
    if (!slug.test(plan) || !slug.test(item) || MODES.has(plan)) return;
    Object.assign(ns, { plan, item, skip: [] });
    nulls =
      "repo plans_dir state note ref needs_owner after thread owner_thread thread_harness replace_thread event_file snapshot worker_run only dispatch catalog selection expected observed ledger role complexity risk provider model effort service_tier executed_model complete_event relayed_from source failure_class by_ref fields limit";
    booleans =
      "new no_needs_owner json apply receipt pay_per_use_approved abandon_dispatch multi_item check_plan";
    flags = itemFlags;
  } else if (command === "operator-turn") {
    if (args.shift() !== "acquire") return;
    Object.assign(ns, { verb: "acquire", outcome: "ok" });
    nulls =
      "resource owner operation ttl_seconds token token_file fingerprint reason actor state_dir";
    booleans = "json";
    flags = turnFlags;
  }
  for (const name of ("current_harness assets now " + nulls).split(" ")) ns[name] = null;
  for (const name of booleans.split(" ")) ns[name] = false;
  const clean = argv.slice(0, argv.length - args.length);
  const turn = readFlags(args, flags, ns, clean, caller);
  if (!turn) return;
  if (command === "operator-turn") {
    if (ns.resource === null) return;
    return { ns, clean, refusal: refuseKeyedAcquire(turn) };
  }
  if (ns.event === "friction" || ns.state === "in progress") return { ns, clean };
  return;
}

function turnValue(value: string, cut: number): boolean {
  return ascii.test(value) && (cut >= 0 || !value.startsWith("-") || integer.test(value));
}

function readFlags(
  args: string[],
  flags: Set<string>,
  ns: Record<string, unknown>,
  clean: string[],
  caller: Caller,
) {
  const turn = new Map<string, string>();
  while (args.length) {
    const token = args.shift();
    if (token?.startsWith("--") !== true) return;
    const cut = token.indexOf("=");
    const name = token.slice(2, cut < 0 ? undefined : cut);
    const field = name.replaceAll("-", "_");
    const value = cut < 0 ? args.shift() : token.slice(cut + 1);
    if (!flags.has(name) || ns[field] !== null || value === undefined) return;
    if (flags === turnFlags && name !== "assets") {
      if (!turnValue(value, cut)) return;
      if (name === "ttl-seconds" && !integer.test(value)) return;
      turn.set("--" + name, value);
      ns[field] = name === "ttl-seconds" ? Number(value) : value;
    } else {
      if (value.startsWith("-") || !value.trim()) return;
      opaqueArgument(value, caller.env);
      ns[field] = value;
    }
    if (name !== "assets") clean.push("--" + name, value);
  }
  return turn;
}

function capture(
  command: string,
  parsed: NonNullable<ReturnType<typeof parse>>,
  caller: Caller,
  ledger: string,
) {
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
