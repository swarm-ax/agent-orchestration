import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { admitAssetsMapping } from "./commands/assets/admit.ts";
import { assetsPath, preference } from "./core/assets.ts";
import { opaqueArgument } from "./host/text.ts";
import { fileFlock, flock, type Output } from "./idempotency-store.ts";
import { pythonRegex } from "./parity/regex.ts";
import { dispatchSliceC } from "./slice-router/entry.ts";
import { resetWrite } from "./slice-router/wrote.ts";

export function directory(cwd: unknown): string | undefined {
  if (cwd === undefined || cwd === null) return process.cwd();
  if (typeof cwd !== "string" || !cwd || !cwd.isWellFormed()) return undefined;
  try {
    accessSync(cwd, constants.X_OK);
    if (statSync(cwd).isDirectory()) return realpathSync.native(cwd);
  } catch {
    return undefined;
  }
  return undefined;
}

type Caller = { cwd: string; env: NodeJS.ProcessEnv };
type Form = { nulls: string; booleans: string; flags: string };
const forms: Record<string, Form> = {
  log: {
    nulls:
      "surface_rule ledger catalog event failure_stage pr_head revert_sha phase claim repo_dir defer_rows closed_issue complexity risk surface provider model effort service_tier reviewer outcome run_id findings unflagged repo ref failure_class role rubric requested effective category severity note component issue",
    booleans: "if_due ui handback provisional unlinked",
    flags: "event ref note repo category severity assets",
  },
  item: {
    nulls:
      "repo plans_dir state note ref needs_owner after thread owner_thread thread_harness replace_thread event_file snapshot worker_run only dispatch catalog selection expected observed ledger role complexity risk provider model effort service_tier executed_model complete_event relayed_from source failure_class by_ref fields limit",
    booleans:
      "new no_needs_owner json apply receipt pay_per_use_approved abandon_dispatch multi_item check_plan",
    flags: "state note",
  },
  "operator-turn": {
    nulls:
      "resource owner operation ttl_seconds token token_file fingerprint reason actor state_dir",
    booleans: "json",
    flags: "resource owner operation",
  },
};
const slug = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9_-]{0,62}\Z`);
const retention = pythonRegex(String.raw`^[1-9][0-9]{0,5}\Z`);
const hint = "use a new --idempotency-key after addressing this result";
function parse(command: string, argv: string[], caller: Caller) {
  const spec = forms[command];
  if (!Object.hasOwn(forms, command) || spec === undefined) return;
  const ns: Record<string, unknown> = { cmd: command, full: false };
  for (const name of ("current_harness assets now " + spec.nulls).split(" ")) ns[name] = null;
  for (const name of spec.booleans.split(" ")) ns[name] = false;
  const args = [...argv];
  if (command === "item") {
    const [plan = "", item = ""] = args.splice(0, 2);
    if (
      !slug.test(plan) ||
      !slug.test(item) ||
      ["sync", "ready", "lifecycle", "handoff"].includes(plan)
    )
      return;
    Object.assign(ns, { plan, item, skip: [] });
  }
  if (command === "operator-turn") {
    if (args.shift() !== "acquire") return;
    Object.assign(ns, { verb: "acquire", outcome: "ok" });
  }
  const clean = readFlags(argv, args, ns, spec, caller);
  if (clean === undefined) return;
  if (!validForm(command, ns)) return;
  return { ns, clean };
}
function validForm(command: string, ns: Record<string, unknown>) {
  if (command === "item") return ns.state === "in progress";
  if (command === "operator-turn") return ![ns.owner, ns.operation, ns.resource].includes(null);
  return (
    ns.event === "friction" &&
    [ns.ref, ns.repo].every((v) => v === null || (typeof v === "string" && slug.test(v)))
  );
}
function readFlags(
  argv: string[],
  args: string[],
  ns: Record<string, unknown>,
  spec: Form,
  caller: Caller,
) {
  const clean = argv.slice(0, argv.length - args.length);
  while (args.length) {
    const token = args.shift() ?? "";
    if (!token.startsWith("--")) return;
    const cut = token.indexOf("=");
    const name = token.slice(2, cut < 0 ? undefined : cut);
    const value = cut < 0 ? args.shift() : token.slice(cut + 1);
    if (
      !spec.flags.split(" ").includes(name) ||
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
  return clean;
}
function capture(command: string, args: string[], caller: Caller): Output {
  if (command === "operator-turn")
    return {
      status: 1,
      stdout:
        "error: acquire prints the token once; run it without --idempotency-key (receipts would store it)\naction: fix the arguments; run orch.py operator-turn --help; " +
        hint +
        "\n",
      stderr: "",
    };
  resetWrite();
  try {
    const route = {
      env: caller.env,
      assets: { preferences: { runtime: { engine: "ts" } } },
      nativeAvailable: false,
      nodeAvailable: true,
    };
    const answer = dispatchSliceC(command, args, { cwd: caller.cwd, route });
    if (answer.status === "defer") throw Error(answer.reason);
    const { exitCode: status, stdout, stderr } = answer;
    if (status === 0) return { status, stdout, stderr };
    const lines = stdout.trimEnd().split("\n");
    const last = lines.at(-1) ?? "";
    const text =
      last.startsWith("action: ") || last.includes("; action: ")
        ? lines.join("\n") + "; "
        : stdout + "action: ";
    return { status, stdout: text + hint + "\n", stderr };
  } finally {
    resetWrite();
  }
}
function physical(path: string): string {
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return realpathSync.native(path);
  const parent = dirname(path);
  return parent === path ? path : join(physical(parent), path.slice(parent.length));
}
function planPath(plan: unknown, cwd: string, assets: string) {
  if (typeof plan !== "string") return;
  const local = resolve(cwd, plan);
  return physical(existsSync(local) ? local : join(dirname(assets), "plans", plan + ".md"));
}
function unsafePath(path: unknown) {
  return (
    typeof path === "string" &&
    (path.split("/").includes("..") || path.endsWith("/") || path.endsWith("/."))
  );
}
function prepareKey(
  command: string,
  argv: string[],
  caller: Caller,
  key: string,
  encode: (v: unknown) => string,
): (() => Output) | undefined {
  try {
    const parsed = parse(command, argv, caller);
    const home = caller.env.HOME;
    if (!parsed || home === undefined || !isAbsolute(home)) return;
    accessSync(flock, constants.X_OK);
    const raw = assetsPath(caller.env, home);
    if ([raw, parsed.ns.assets].some(unsafePath)) return;
    const fallback = resolve(caller.cwd, raw);
    const assets =
      typeof parsed.ns.assets === "string" ? resolve(caller.cwd, parsed.ns.assets) : fallback;
    for (const path of new Set([assets, fallback])) {
      if (!existsSync(path)) continue;
      const info = statSync(path);
      if (!info.isFile() || info.size > 1048576) return;
      const text = readFileSync(path, "utf8");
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
    const target = planPath(parsed.ns.plan, caller.cwd, assets);
    if (target !== undefined && existsSync(target + ".dispatch.json")) return;
    return () => {
      if (!retention.test(days)) throw Error("invalid retention");
      return fileFlock(root, key, Number(days), { ledger, fingerprint }, () => {
        const result = capture(command, parsed.clean, { ...caller, env });
        const streams = result.status === 0 && command === "log" ? [ledger] : [];
        const files =
          result.status === 0 && target !== undefined ? [{ path: target, transient: false }] : [];
        return { result, streams, files };
      });
    };
  } catch {
    return undefined;
  }
}

export const validKey = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,128}\Z`);

export function deferOptions(argv: string[], harness: string | null, method: string): boolean {
  if (harness?.startsWith("-") === true) return true;
  return (
    ((method !== "query" && harness !== null) || argv.includes("--help") || argv.includes("-h")) &&
    argv.some((arg) => arg.split("=")[0] === "--idempotency-key")
  );
}
type Reply = { jsonrpc: string; id: unknown; result?: unknown; error?: unknown };
export function keyedAction(
  command: string,
  argv: string[],
  caller: Caller,
  id: unknown,
  index: number,
  key: string | undefined,
  encode: (v: unknown) => string,
): Reply | (() => Reply) | undefined {
  const separate = argv[index] === "--idempotency-key";
  if (key === undefined || (separate && key.startsWith("-"))) return;
  const run = prepareKey(command, argv.toSpliced(index, separate ? 2 : 1), caller, key, encode);
  if (!run) return;
  const refused = {
    jsonrpc: "2.0",
    id,
    error: { code: -32000, message: "Command could not complete; check inputs and local state" },
  };
  if (!validKey.test(key)) return refused;
  return () => {
    try {
      return { jsonrpc: "2.0", id, result: run() };
    } catch {
      return refused;
    }
  };
}
