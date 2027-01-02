// #3391: refuse to write a native `review-round` row whose `--ref` names no verified repository,
// unless this repository already started rounds under an unverified spelling for that item (#908).
// Runs after parsing, pre-ledger checks, cap/inspection routes, and dry validation so it never
// masks parse errors or unrelated earlier holds, and leaves zero locks, files, or rows behind.
import { dirname, join, resolve } from "node:path";

import { shellQuote as quoted } from "../../commands-dispatch/pycompat.ts";
import { echoed, rerunArgs } from "../shared/flat-ref.ts";
import { REVIEW_ROUND_SPEC } from "../shared/namespace-specs.ts";
import { expandUser } from "../shared/paths.ts";
import { truthy, type Row } from "./projection.ts";
import { assetsPath } from "./round-adapters.ts";
import { shortRef, startedShort, type ShortRef } from "./short-ref.ts";

/** Thrown before any lock or write when native `review-round` holds an unverified `--ref` (#3391). */
export class ReviewShortRefHold extends Error {}

/** True when the recorded dry row triggers a post-record non-0 exit (mandatory verification hold
 *  or full-rebase close) that `#3391` must never overwrite. */
export const blocksPostRecord = (row: Row): boolean =>
  truthy(row.unexecuted) || (row.full_rebase === true && row.cap_decision === "close-and-redesign");

type Option = { name: string; value: string; at: number; prefix: string };

const FLAGS = new Map(
  REVIEW_ROUND_SPEC.actions.flatMap((act) =>
    act.flags.map((flag) => [flag, act.kind === "store_true"] as const),
  ),
);
const NAMES = [...FLAGS.keys()];

function readReviewOptions(argv: readonly string[]): Map<string, Option> {
  const found = new Map<string, Option>();
  for (let at = 0; at < argv.length && argv[at] !== "--"; at++) {
    const token = argv[at] ?? "";
    if (!token.startsWith("--")) continue;
    const cut = token.indexOf("=");
    const flag = cut < 0 ? token : token.slice(0, cut);
    const near = NAMES.filter((n) => n.startsWith(flag));
    const name = FLAGS.has(flag) ? flag : near.length === 1 ? near[0] : undefined;
    if (name === undefined || FLAGS.get(name) === true) continue;
    const value = cut >= 0 ? token.slice(cut + 1) : argv[at + 1];
    if (value === undefined) continue;
    found.set(name, {
      name,
      value,
      at: cut >= 0 ? at : ++at,
      prefix: cut >= 0 ? token.slice(0, cut + 1) : "",
    });
  }
  return found;
}

const CHECKOUT = '"${CHECKOUT:?}"';
const FULL_REF = '"${FULL_REF:?}"';

function refusal(
  argv: readonly string[],
  held: Option,
  { raw, item, claim, choices, provable, local }: ShortRef,
  root: string,
  dir: Option | undefined,
): string {
  const blank = argv.map((arg, at) => (at === held.at ? "" : arg));
  const { words, note } = rerunArgs(blank, "orch.py review-round");
  const run = (ref: string, elsewhere = false): string => {
    const next = [...words];
    next[held.at] = held.prefix + ref;
    if (elsewhere && dir !== undefined) next[dir.at] = dir.prefix + CHECKOUT;
    else if (elsewhere) next.unshift("--repo-dir " + CHECKOUT);
    return "run orch.py review-round " + next.join(" ");
  };
  const lead = `hold review-round; ${echoed(raw)} names no verified repository, so no later command could match its review rows; nothing was written; `;
  const same = (full: string) =>
    `use ${full} in select, dispatch-check and land-check too; ${note}`;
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

export interface ReviewShortRefContext {
  readonly cwd: string;
  readonly root: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string | undefined;
  readonly repo: string;
  readonly hasRepoDir: boolean;
  readonly assetsArg: string | undefined;
  readonly ledgerArg: string | undefined;
}

export function reviewShortRefHold(
  argv: readonly string[],
  ctx: ReviewShortRefContext,
): string | undefined {
  const options = readReviewOptions(argv);
  const held = options.get("--ref");
  const where = { cwd: ctx.root, env: ctx.env };
  const ref =
    held === undefined ? undefined : shortRef(held.value, where, ctx.repo, ctx.hasRepoDir);
  if (held === undefined || ref === undefined) return undefined;
  const home = ctx.home ?? ctx.env.HOME ?? "";
  const abs = (p: string) => resolve(ctx.cwd, expandUser(p, home) ?? p);
  const assets = abs(ctx.assetsArg ?? assetsPath(ctx.env, home));
  const ledger = abs(ctx.ledgerArg ?? join(dirname(assets), "ledger.jsonl"));
  if (startedShort(ref, { where, repo: ctx.repo, assets, ledger })) return undefined;
  return refusal(argv, held, ref, ctx.root, options.get("--repo-dir"));
}
