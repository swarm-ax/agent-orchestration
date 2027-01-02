// The item a reviewer `select` is for, as the holds see it: the rows that could name it, and the
// local plans that could move their rounds to it.
import {
  parseGithubRemote,
  numbered,
  plainSelectIgnore,
  PULL,
  subjectOf,
  type Subject,
} from "../commands-dispatch/verdict-subject.ts";
import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import { git } from "../commands/ledger/log-repo.ts";
import { preference } from "../core/entry.ts";
import { strip, type YamlMap } from "../core/yaml.ts";
import { otherItems, type OtherItemEvidence } from "../host/other-items.ts";
import type { Row } from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { selectRef, unprovenPull } from "./select-claim.ts";
import { deferNow, type RoutingEnv, transfersSet } from "./types.ts";

// The refs Python reads a number from: `7`, `#7`, `pr-7` and `name#7`.
const CLAIM = pythonRegex(String.raw`^(?:pr[-_ #]*|#|[\w./-]+#)?0*([0-9]+)\Z`, "i");

// `pr7` and `007` name a number to the claim rules and not to the rows' readers; `item` is what an
// empty ref cleans to.
const ODD = pythonRegex(String.raw`^(?:pr[0-9]|#?0|item\Z)`, "i");

const DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);

type Where = Parameters<typeof git>[0];

export type Item = Subject & { number: string | undefined; claimItem?: string };

export function requireClaimHistory(
  item: Item,
  rows: readonly Row[],
  ranged: boolean | undefined,
): void {
  if (item.claimItem === undefined) return;
  if (ranged !== undefined) deferNow("a non-numeric claim with a review range needs Python");
  if (rows.some((row) => row["event"] === "identity-correction"))
    deferNow("identity corrections need Python");
}

function checkoutRemotes(where: Where): ReadonlySet<string> | undefined {
  const listed = git(where, ["remote"]);
  if (listed.code !== 0) return;
  const remotes = new Set<string>();
  for (const name of listed.stdout.split("\n")) {
    if (name === "") continue;
    const result = git(where, ["remote", "get-url", "--", name]);
    const endpoint = parseGithubRemote(result.stdout.trim());
    if (result.code !== 0 || endpoint === undefined) return;
    remotes.add(endpoint);
  }
  return remotes;
}

/** A pull request a remote proves, or a local ref of a ported form. In a `given` checkout, also a
 * pull request no remote proves. */
export function itemOf(
  ref: string,
  repo: string,
  assets: YamlMap,
  where: Where,
  env: RoutingEnv,
  evidence: OtherItemEvidence,
  given = false,
): Item {
  // A transfer lets another repository's rows count for this one.
  if (transfersSet(preference(assets, "review.repo_transfers"))) deferNow("repository transfers");
  const pull = PULL.exec(ref);
  const unproven =
    given && pull !== null ? unprovenPull(pull[1] ?? "", pull[2] ?? "", where) : undefined;
  if (pull !== null && unproven === undefined) {
    const subject = subjectOf(ref, repo, assets, { ...env, cwd: where.cwd }, evidence);
    return { ...subject, number: pull[2] };
  }
  const { identity, claimItem } = unproven ?? selectRef(ref, repo, where);
  const aliases = repoAliases(assets);
  if (claimItem !== undefined) {
    const label = claimItem.toLowerCase();
    const provenUrl = identity["kind"] === "pr" && ref.startsWith("https://");
    return {
      ref,
      repo,
      number: undefined,
      claimItem,
      aliases,
      identity,
      names:
        given && DIGITS.test(claimItem)
          ? numbered(claimItem)
          : (held) => held.toLowerCase().includes(label),
      elsewhere: (row, selecting = false) => {
        // The scan reads the rows of a pull request its URL proves; its cap decisions stay out.
        if (selecting && provenUrl && row["event"] !== "review-cap") return undefined;
        return selecting && plainSelectIgnore(row, { ref, repo, aliases, identity })
          ? false
          : deferNow("other rows name the pull request");
      },
    };
  }
  if (ODD.test(ref)) deferNow("a ref Python reads another way");
  const number = CLAIM.exec(ref)?.[1];
  const alias = (name: string): string => aliasRepo(name, aliases) ?? name;
  if (number !== undefined) {
    let remotes: ReadonlySet<string> | undefined;
    const selectRemotes = () => (remotes ??= checkoutRemotes(where));
    const elsewhere = otherItems({ repo, number, alias, where, evidence, selectRemotes });
    return { ref, repo, aliases, number, identity, elsewhere, names: numbered(number) };
  }
  const label = ref.toLowerCase();
  // Another repository's row under the same label could be this item's.
  const elsewhere = (): undefined => undefined;
  const names = (held: string): boolean => held.toLowerCase().includes(label);
  return { ref, repo, aliases, number, identity, elsewhere, names };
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
const OBJECT_FIELDS = ["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"];

/** Candidate full SHAs from rows belonging to other repositories that may name this item. */
export function candidateObjectOids(rows: readonly Row[], item: Item, repo: string): string[] {
  const oids: string[] = [];
  for (const row of rows) {
    const ref = row["ref"];
    const other = row["repo"];
    if (typeof ref !== "string" || typeof other !== "string" || other === repo) continue;
    const identity = row["ref_identity"];
    if (!item.names(ref) && (identity === undefined || !item.names(JSON.stringify(identity))))
      continue;
    for (const field of OBJECT_FIELDS) {
      const value = row[field];
      if (typeof value === "string" && SHA.test(value)) oids.push(value);
    }
  }
  return oids;
}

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
export function deferPlanChain(
  rows: readonly Row[],
  tip: string | undefined,
  within: (older: string, newer: string) => boolean,
): void {
  if (tip === undefined) return;
  const implemented = headsFrom(rows, "implementation", tip);
  if (implemented.length === 0) return;
  const reviewed = headsFrom(rows, "review-round", tip).filter((head) => within(head, "HEAD"));
  for (const head of reviewed) {
    if (implemented.some((first) => within(first, head))) deferNow(PLAN_MOVES);
  }
}

export function requireNoPlanTransfer(rows: readonly Row[], where: Where): string | undefined {
  const tip = transferTip(where);
  const moves = (row: Row): boolean => row["event"] === "implementation" && row["base"] === tip;
  const mover = tip === undefined ? undefined : rows.find(moves);
  if (mover !== undefined) deferNow(PLAN_MOVES);
  return tip;
}
