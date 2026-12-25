// The item a reviewer `select` is for, as the holds see it: the rows that could name it, and the
// local plans that could move their rounds to it.
import { numbered, PULL, subjectOf, type Subject } from "../commands-dispatch/verdict-subject.ts";
import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import { portedRef, refIdentity } from "../commands/ledger/attempt.ts";
import { git } from "../commands/ledger/log-repo.ts";
import { preference } from "../core/entry.ts";
import { strip, type YamlMap } from "../core/yaml.ts";
import { otherItems } from "../host/other-items.ts";
import type { Row } from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

// The refs Python reads a number from: `7`, `#7`, `pr-7` and `name#7`.
const CLAIM = pythonRegex(String.raw`^(?:pr[-_ #]*|#|[\w./-]+#)?0*([0-9]+)\Z`, "i");

// `pr7` and `007` name a number to the claim rules and not to the rows' readers; `item` is what an
// empty ref cleans to.
const ODD = pythonRegex(String.raw`^(?:pr[0-9]|#?0|item\Z)`, "i");

type Where = Parameters<typeof git>[0];

export type Item = Subject & { number: string | undefined };

/** A pull request a remote proves, or a local ref of a ported form. */
export function itemOf(
  ref: string,
  repo: string,
  assets: YamlMap,
  where: Where,
  env: RoutingEnv,
): Item {
  // A transfer lets another repository's rows count for this one.
  if (preference(assets, "review.repo_transfers") !== undefined) deferNow("repository transfers");
  const pull = PULL.exec(ref);
  if (pull !== null) {
    const subject = subjectOf(ref, repo, assets, { ...env, cwd: where.cwd });
    return { ...subject, number: pull[2] };
  }
  if (!portedRef(ref)) deferNow("ref form needs the claim rules");
  if (ODD.test(ref)) deferNow("a ref Python reads another way");
  const identity: Record<string, unknown> = refIdentity(repo, ref);
  const number = CLAIM.exec(ref)?.[1];
  const aliases = repoAliases(assets);
  const alias = (name: string): string => aliasRepo(name, aliases) ?? name;
  if (number !== undefined) {
    const elsewhere = otherItems({ repo, number, alias, where });
    return { ref, repo, number, identity, elsewhere, names: numbered(number) };
  }
  const label = ref.toLowerCase();
  // Another repository's row under the same label could be this item's.
  const elsewhere = (): undefined => undefined;
  const names = (held: string): boolean => held.toLowerCase().includes(label);
  return { ref, repo, number, identity, elsewhere, names };
}

const PLAN_MOVES = "a local plan may move its rounds here";

/** `evaluate_plan_refsw` moves a local plan's rounds to the change its commits became. It takes a
 * plan based on the one tip the remote's `HEAD` names, under a checkout that has moved past it:
 * that tip, or `undefined` when no plan can move. */
export function transferTip(where: Where): string | undefined {
  const format = "--format=%(refname) %(objectname)";
  const listed = git(where, ["for-each-ref", format, "refs/remotes"]);
  if (listed.code !== 0) return undefined;
  const tips = new Set<string>();
  for (const line of listed.stdout.split("\n")) {
    const [name = "", tip = ""] = line.split(" ");
    if (name.endsWith("/HEAD")) tips.add(tip);
  }
  const [tip] = [...tips];
  if (tips.size !== 1 || tip === git(where, ["rev-parse", "HEAD"]).stdout.trim()) return undefined;
  return tip;
}

const SHA = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);

const sha = (value: unknown): string => {
  const text = typeof value === "string" ? strip(value).toLowerCase() : "";
  return SHA.test(text) ? text : "";
};

/** The heads of one event's rows whose range starts at `tip`. */
function headsFrom(rows: readonly Row[], event: string, tip: string): string[] {
  const found = new Set<string>();
  for (const row of rows) {
    const head = row["event"] === event && sha(row["base"]) === tip ? sha(row["head"]) : "";
    if (head !== "" && head !== tip) found.add(head);
  }
  return [...found];
}

/** `evaluate_plan_refsw` moves a plan's rounds here only when its implementation head and then a
 * reviewed one, both based on the remote's tip, are in this checkout's history. Which plan each row
 * names stays Python's, so any such pair defers. */
export function deferPlanChain(rows: readonly Row[], tip: string | undefined, where: Where): void {
  if (tip === undefined) return;
  const implemented = headsFrom(rows, "implementation", tip);
  if (implemented.length === 0) return;
  const within = (older: string, newer: string): boolean =>
    git(where, ["--no-replace-objects", "merge-base", "--is-ancestor", older, newer]).code === 0;
  const reviewed = headsFrom(rows, "review-round", tip).filter((head) => within(head, "HEAD"));
  if (reviewed.some((head) => implemented.some((first) => within(first, head))))
    deferNow(PLAN_MOVES);
}

export function requireNoPlanTransfer(rows: readonly Row[], where: Where): void {
  const tip = transferTip(where);
  const moves = (row: Row): boolean => row["event"] === "implementation" && row["base"] === tip;
  if (tip !== undefined && rows.some(moves)) deferNow(PLAN_MOVES);
}
