// #3391: a review row whose `--ref` names no verified repository matches no spelling of its item
// afterwards, so `review-round --selection` can never bind it. A reviewer `select` refuses such a ref
// before any row, ranking or lock, whether or not the engine models the rest of the call.
import { dirname, resolve } from "node:path";

import cli from "../../contracts/cli-v1.json" with { type: "json" };
import { shellQuote } from "../commands-dispatch/pycompat.ts";
import { shortRef, startedShort, type ShortRef } from "../commands/review/short-ref.ts";
import { echoed } from "../commands/shared/flat-ref.ts";
import { expandUser } from "../commands/shared/paths.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runSelect } from "./select.ts";
import {
  action,
  guarded,
  handled,
  ledgerFile,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";

const NAMES: readonly string[] = cli.orch.select;
const NUMERIC = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const UNSAFE = pythonRegex(String.raw`[^A-Za-z0-9._-]+`, "g");
const EDGES = pythonRegex(String.raw`^[-.]+|[-.]+\Z`, "g");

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
    if (value === undefined || value.startsWith("-")) continue;
    found.set(name, { name, value, at: ++at, prefix: "" });
  }
  return found;
}

/** `select` again with `ref`, and with a checkout to name when this one proves nothing. */
function rerun(argv: readonly string[], held: Option, ref: string, dir?: Option | null): string {
  const words = argv.map((arg, at) => {
    if (at === held.at) return shellQuote(held.prefix + ref);
    return dir?.at === at ? `${dir.prefix}"\${CHECKOUT:?}"` : echoed(arg);
  });
  if (dir === null) words.unshift('--repo-dir "${CHECKOUT:?}"');
  return "orch.py select " + words.join(" ");
}

/** The hold of a reviewer `select` whose `--ref` names no verified repository, else undefined. */
function shortRefHold(argv: readonly string[], env: RoutingEnv): RoutingResult | undefined {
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
  const ledgerPath = text("--ledger") || undefined;
  const ledger = ledgerFile({ ...env, ledgerPath }, dirname(assets));
  if (startedShort(ref, { where, repo, assets, ledger })) return undefined;
  return handled(3, [action(refusal(argv, held, ref, root, dir))]);
}

/** What to run instead: under a ref the checkout proves, or naming what would prove one. */
function refusal(
  argv: readonly string[],
  held: Option,
  ref: ShortRef,
  root: string,
  dir: Option | undefined,
): string {
  const { item, claim, choices } = ref;
  const lead = `hold selection; ${echoed(ref.raw)} names no verified repository, so no later command could match its review rows; nothing was written; `;
  const same = (full: string) => `use ${full} in dispatch-check, review-round and land-check too; `;
  if (choices.length > 0) {
    const runs = choices.map((full) => "run " + rerun(argv, held, full));
    return lead + same(choices.join(" or ")) + runs.join(" or ");
  }
  if (!claim.includes("/") && (claim !== "" || !NUMERIC.test(item))) {
    const label = ref.raw.replaceAll(UNSAFE, "-").replaceAll(EDGES, "") || "LOCAL-LABEL";
    const local = `for a pull request use github.com/OWNER/REPO#N, and for local work a label without "#"; `;
    return `${lead}${local}${same("the same --ref")}run ${rerun(argv, held, label)}`;
  }
  const full = claim === "" ? `github.com/OWNER/REPO#${item}` : ref.raw;
  const missing = `no fetch remote of ${shellQuote(root)} names ${claim === "" ? "a repository" : echoed(claim)}`;
  const run = rerun(argv, held, full, dir ?? null);
  return `${lead}${missing}: set CHECKOUT to a checkout with that remote; ${same(echoed(full))}run ${run}`;
}

/** The `select` command: the hold comes before everything `runSelect` answers or leaves to Python. */
export const runSelectCommand = (argv: readonly string[], env: RoutingEnv): RoutingResult =>
  guarded(() => shortRefHold(argv, env) ?? runSelect(argv, env), argv);
