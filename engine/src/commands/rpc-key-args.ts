import { opaqueArgument } from "../host/text.ts";
import { pythonRegex } from "../parity/regex.ts";
import { refuseKeyedAcquire } from "./ops/operator-turn.ts";
import { MODES } from "./plans/item-threads.ts";

const logFlags = new Set(["event", "ref", "note", "repo", "category", "severity", "assets"]);
const logNulls =
  "surface_rule ledger catalog event failure_stage pr_head revert_sha phase claim repo_dir defer_rows closed_issue complexity risk surface provider model effort service_tier reviewer outcome run_id findings unflagged repo ref failure_class role rubric requested effective category severity note component issue";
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

export type KeyedArgs = {
  ns: Record<string, unknown>;
  clean: string[];
  refusal?: ReturnType<typeof refuseKeyedAcquire>;
};

export function parseKeyedArgs(
  command: string,
  argv: string[],
  env: NodeJS.ProcessEnv,
  globalHarness?: string,
): KeyedArgs | undefined {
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
  for (const name of ("assets now " + nulls).split(" ")) ns[name] = null;
  ns.current_harness = globalHarness ?? null;
  for (const name of booleans.split(" ")) ns[name] = false;
  const clean = argv.slice(0, argv.length - args.length);
  const turn = readFlags(args, flags, ns, clean, env);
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
  env: NodeJS.ProcessEnv,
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
      opaqueArgument(value, env);
      ns[field] = value;
    }
    if (name !== "assets") clean.push("--" + name, value);
  }
  return turn;
}
