// #3391: a review row whose `--ref` names no verified repository matches no spelling of its item
// afterwards, so `review-round --selection` can never bind it. A reviewer `select` refuses such a ref
// after parsing and before any row, ranking or lock.
import { dirname, join, resolve } from "node:path";

import cli from "../../contracts/cli-v1.json" with { type: "json" };
import { shellQuote as quoted } from "../commands-dispatch/pycompat.ts";
import { shortRef, startedShort, type ShortRef } from "../commands/review/short-ref.ts";
import { echoed, rerunArgs } from "../commands/shared/flat-ref.ts";
import { expandUser } from "../commands/shared/paths.ts";
import { isOptionToken, selectArgvState } from "./argv.ts";
import { SELECT } from "./select-options.ts";
import { runSelect } from "./select.ts";
import {
  action,
  deferNow,
  guarded,
  handled,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";

const NAMES: readonly string[] = cli.orch.select;

/** One option as argparse reads it, by its full name; `at` is the token that holds its value. */
type Option = { name: string; value: string; at: number; prefix: string };

/** The options of `argv`, abbreviations included. An ambiguous or unknown one is argparse's to refuse. */
function readOptions(argv: readonly string[]): Map<string, Option> {
  const found = new Map<string, Option>();
  for (let at = 0; at < argv.length && argv[at] !== "--"; at++) {
    const token = argv[at] ?? "";
    if (!token.startsWith("--")) continue;
    const cut = token.indexOf("=");
    const flag = cut < 0 ? token : token.slice(0, cut);
    const near = NAMES.filter((name) => name.startsWith(flag));
    const name = NAMES.includes(flag) ? flag : near.length === 1 ? near[0] : undefined;
    if (name === undefined) continue;
    if (cut >= 0) {
      found.set(name, { name, value: token.slice(cut + 1), at, prefix: token.slice(0, cut + 1) });
      continue;
    }
    const value = argv[at + 1];
    if (value === undefined || isOptionToken(value, NAMES)) continue;
    found.set(name, { name, value, at: ++at, prefix: "" });
  }
  return found;
}

const CHECKOUT = '"${CHECKOUT:?}"';
const FULL_REF = '"${FULL_REF:?}"';

export type PrefixedDiscovery = () => "supply" | "held" | "passthrough";

function checkSelectArgv(
  argv: readonly string[],
  env: RoutingEnv,
  prefix: readonly string[],
  prefixedDiscovery?: PrefixedDiscovery,
): "hold" | "skip" {
  const reject = (): never => {
    if (env.selectCapture !== undefined) env.selectCapture.argvRejected = true;
    return deferNow("flag needs argparse");
  };
  const state = selectArgvState(SELECT, argv);
  if (state === "invalid") return reject();
  if (state === "omitted" && prefix.length > 0) {
    const outcome = prefixedDiscovery?.() ?? "passthrough";
    if (outcome === "held") return "skip";
    if (outcome === "passthrough") return reject();
  }
  return "hold";
}

/** The hold of a reviewer `select` whose `--ref` names no verified repository, else undefined. */
function shortRefHold(
  argv: readonly string[],
  env: RoutingEnv,
  prefix: readonly string[] = [],
  prefixedDiscovery?: PrefixedDiscovery,
): RoutingResult | undefined {
  if (argv.includes("--help") || argv.includes("-h")) return undefined;
  const options = readOptions(argv);
  const text = (name: string) => options.get(name)?.value ?? "";
  const held = options.get("--ref");
  // Without an implementer a reviewer call is refused before it writes.
  if (held === undefined || text("--implementer") === "") return undefined;
  if (!["", "reviewer"].includes(text("--role"))) return undefined;
  const dir = options.get("--repo-dir");
  const path = expandUser(text("--repo-dir"), env.env.HOME) ?? "";
  const root = path === "" ? env.repoRoot || env.cwd : resolve(env.cwd, path);
  const [where, repo] = [{ cwd: root, env: env.env }, text("--repo")];
  const ref = shortRef(held.value, where, repo, dir !== undefined);
  if (ref === undefined) return undefined;
  const assets = resolve(env.cwd, text("--assets") || env.assetsPath);
  const ledger = resolve(env.cwd, text("--ledger") || join(dirname(assets), "ledger.jsonl"));
  if (startedShort(ref, { where, repo, assets, ledger })) return undefined;
  if (checkSelectArgv(argv, env, prefix, prefixedDiscovery) === "skip") return undefined;
  return handled(3, [action(refusal(argv, held, ref, root, dir, prefix))]);
}

/** What to run instead. Every command printed runs as it stands, or stops until the variables the
 * action names are set, and none is refused here again. */
function refusal(
  argv: readonly string[],
  held: Option,
  { raw, item, claim, choices, provable, local }: ShortRef,
  root: string,
  dir: Option | undefined,
  prefix: readonly string[] = [],
): string {
  // The ref goes in later: its old value needs no variable, nor does a checkout to replace.
  const blank = argv.map((arg, at) => (at === held.at ? "" : arg));
  const prefixed = prefix.length > 0;
  const { words: allWords, note } = prefixed
    ? rerunArgs([...prefix, "select", ...blank])
    : rerunArgs(blank, "orch.py select");
  const head = prefixed ? [...allWords.slice(0, prefix.length), "select"] : ["select"];
  const words = prefixed ? allWords.slice(prefix.length + 1) : allWords;
  const run = (ref: string, elsewhere = false): string => {
    const next = [...words];
    next[held.at] = held.prefix + ref;
    if (elsewhere && dir !== undefined) next[dir.at] = dir.prefix + CHECKOUT;
    else if (elsewhere) next.unshift("--repo-dir " + CHECKOUT);
    return "run orch.py " + [...head, ...next].join(" ");
  };
  const lead = `hold selection; ${echoed(raw)} names no verified repository, so no later command could match its review rows; nothing was written; `;
  const same = (full: string) =>
    `use ${full} in dispatch-check, review-round and land-check too; ${note}`;
  if (choices.length > 0)
    return (
      lead + same(choices.join(" or ")) + choices.map((full) => run(quoted(full))).join(" or ")
    );
  const lacks = `no fetch remote of ${echoed(root)} names ${claim === "" ? "its repository" : echoed(claim)}; `;
  const work = `for local work without a pull request ${run(local)}`;
  const literal = provable && quoted(raw) === echoed(raw);
  const set = literal
    ? ""
    : ` and FULL_REF to its URL or github.com/OWNER/REPO#${Number(item) > 0 ? item : "N"}`;
  const pull = `for a pull request set CHECKOUT to a checkout with its fetch remote${set}, then ${run(literal ? quoted(raw) : FULL_REF, true)}`;
  const ways = literal ? [pull, work] : [work, pull];
  return lead + lacks + same("the --ref you run with") + ways.join(" or, ");
}

/** The short-ref hold alone, for prefixed `select` calls whose other forms stay Python's. */
export function holdSelectShortRef(
  argv: readonly string[],
  env: RoutingEnv,
  prefix: readonly string[] = [],
  prefixedDiscovery?: PrefixedDiscovery,
): RoutingResult | undefined {
  let held: RoutingResult | undefined;
  const checked = guarded(() => {
    held = shortRefHold(argv, env, prefix, prefixedDiscovery);
    return held ?? handled(0, []);
  }, argv);
  return held !== undefined || checked.kind === "defer" ? checked : undefined;
}

/** The `select` command: the hold comes before everything `runSelect` answers or leaves to Python. */
export const runSelectCommand = (argv: readonly string[], env: RoutingEnv): RoutingResult =>
  guarded(() => shortRefHold(argv, env) ?? runSelect(argv, env), argv);
